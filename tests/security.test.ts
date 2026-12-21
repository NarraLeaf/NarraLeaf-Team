/**
 * Phase G: two-step sign-in, API tokens, reset links, the call gate, audit
 * filters, the tar writer and reader, backups and restore, storage quotas, the
 * LDAP bind codec, and the OIDC id_token check.
 */
import { createSign, generateKeyPairSync, type JsonWebKey } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createGunzip } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { parseArgs } from "../src/args.js";
import {
  createBackup,
  exportProject,
  listBackups,
  PID_FILE,
  PROJECT_EXPORT,
  PROJECT_EXPORT_LEFT_OUT,
  pruneBackups,
  restoreBackup,
  writePidFile,
} from "../src/backup.js";
import { recordActivity } from "../src/collab/activity.js";
import { recordBuild, storageRoom, storageView } from "../src/collab/builds.js";
import { notify } from "../src/collab/notifications.js";
import { createTodo } from "../src/collab/todos.js";
import { setWatch } from "../src/collab/watches.js";
import { createWebhook, recordWebhookDelivery } from "../src/collab/webhooks.js";
import { addComment, createThread, deleteComment, editComment } from "../src/comments/store.js";
import { createApiToken, identifyApiToken, listApiTokens, revokeApiToken } from "../src/identity/apitokens.js";
import { pageDecisions, recordDecision } from "../src/identity/audit.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { bindDnFor, bindRequest, bindResult, escapeDnValue } from "../src/identity/ldap.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { BUILD_LIMIT_MB, OIDC_CREATE, REQUIRE_TWO_FACTOR, setPolicy, STORAGE_QUOTA_MB } from "../src/identity/policy.js";
import { createPasswordReset, resetTarget, usePasswordReset } from "../src/identity/resets.js";
import { SignInLimiter } from "../src/identity/signin.js";
import { externalAccount, usernameFrom } from "../src/identity/sso.js";
import {
  base32Decode,
  base32Encode,
  beginTotp,
  confirmTotp,
  hotp,
  matchTotp,
  totpCode,
  totpState,
  verifySecondFactor,
} from "../src/identity/totp.js";
import {
  createUser,
  deleteUser,
  disableUser,
  enableUser,
  lockUser,
  requireUser,
  revokeUserTokens,
  unlockUser,
} from "../src/identity/users.js";
import { discoverableProjects, listAccessRequests, createAccessRequest } from "../src/collab/access.js";
import {
  editableAreas,
  mayOpenRepository,
  maySeeProject,
  projectRole,
  removeProjectMember,
  repositoryProjectIds,
  repositoryRefusalOf,
  visibleProjectIds,
} from "../src/projects/members.js";
import { createProject, newProjectId } from "../src/projects/registry.js";
import { extractTarGz, safeTarget, writeTarGzFile, type TarEntry } from "../src/tar.js";
import { MethodError, type MethodContext } from "../src/team/methods.js";
import { securityMethods } from "../src/team/methods/security.js";
import { gateCall } from "../src/team/session.js";
import { oidcIdentity, verifyIdToken } from "../src/web/consoleSecurity.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-security-");
const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);
const PASSWORD = "a password nobody guesses";

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

async function team() {
  const root = await temporaryRoot();
  const database = await openMigratedDatabase(identityLayout(root).databasePath);
  databases.push(database);
  for (const username of ["ada", "eve"]) {
    await createUser(database, hasher, { username, password: PASSWORD });
  }
  const ada = requireUser(database, "ada");
  const project = createProject(database, { id: newProjectId(), name: "harbour", createdBy: ada.id });
  const other = createProject(database, { id: newProjectId(), name: "lighthouse", createdBy: ada.id });
  return { root, database, ada, eve: requireUser(database, "eve"), project, other };
}

/* -------------------------------------------------------------------- TOTP */

describe("two-step sign-in", () => {
  it("matches the RFC 6238 test vector and round-trips base32", () => {
    // RFC 6238, SHA-1, T = 59s: 94287082, of which an authenticator shows the last six.
    const secret = Buffer.from("12345678901234567890", "ascii");
    expect(hotp(secret, 1)).toBe("287082");
    expect(base32Decode(base32Encode(secret)).equals(secret)).toBe(true);
    expect(totpCode(base32Encode(secret), 59_000)).toBe("287082");
  });

  it("takes a code one step either side, and no further", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890", "ascii"));
    const now = 1_000_000_000_000;
    expect(matchTotp(secret, totpCode(secret, now - 30_000), now)).toBeDefined();
    expect(matchTotp(secret, totpCode(secret, now + 30_000), now)).toBeDefined();
    expect(matchTotp(secret, totpCode(secret, now - 120_000), now)).toBeUndefined();
    expect(matchTotp(secret, "abc", now)).toBeUndefined();
  });

  it("is on only after a confirmed code, refuses a replayed code, and spends recovery codes once", async () => {
    const { database, ada } = await team();
    const secret = beginTotp(database, ada.id);
    const now = 1_700_000_000_000;
    expect(totpState(database, ada.id).enabled).toBe(false);
    expect(confirmTotp(database, ada.id, "000000", now)).toBeUndefined();
    const codes = confirmTotp(database, ada.id, totpCode(secret, now), now);
    expect(codes).toHaveLength(10);
    expect(totpState(database, ada.id).enabled).toBe(true);

    // The code that confirmed it was used; the same one is refused again.
    expect(verifySecondFactor(database, ada.id, totpCode(secret, now), now)).toBe(false);
    const later = now + 60_000;
    expect(verifySecondFactor(database, ada.id, totpCode(secret, later), later)).toBe(true);

    const recovery = codes?.[0] ?? "";
    expect(verifySecondFactor(database, ada.id, recovery, later)).toBe(true);
    expect(verifySecondFactor(database, ada.id, recovery, later)).toBe(false);
  });
});

describe("a second-step code asked of a session that is already signed in", () => {
  /** A session of ada's, with two-step sign-in on, and the two methods that take a code. */
  async function signedIn() {
    const context = await team();
    const { database } = context;
    const secret = beginTotp(database, context.ada.id);
    const recovery = confirmTotp(database, context.ada.id, totpCode(secret, Date.now() - 60_000), Date.now() - 60_000) ?? [];
    const limiter = new SignInLimiter();
    const call = (name: string, code: string, as = "ada"): unknown => {
      const user = requireUser(database, as);
      const found = securityMethods().find((candidate) => candidate.name === name);
      if (found === undefined) throw new Error(`no method ${name}`);
      return found.handle(
        { code },
        {
          options: { database, signIns: limiter } as unknown as MethodContext["options"],
          user,
          account: { username: user.username, displayName: user.displayName } as unknown as MethodContext["account"],
          publish: () => undefined,
          connection: { id: "c", kernel: { agree: () => {}, forget: () => {}, agreed: () => true } },
          presence: {} as MethodContext["presence"],
        },
      );
    };
    const refusals = (): string[] =>
      pageDecisions(database, { limit: 50, allowed: false }).decisions.map((row) => row.detail);
    return { ...context, secret, recovery, call, refusals };
  }

  /** A code that is certainly wrong now: six digits no step in the window shows. */
  function wrongCode(secret: string): string {
    const live = new Set([-30_000, 0, 30_000].map((offset) => totpCode(secret, Date.now() + offset)));
    for (let guess = 0; ; guess += 1) {
      const code = String(guess).padStart(6, "0");
      if (!live.has(code)) return code;
    }
  }

  for (const name of ["account.totp.disable", "account.totp.recovery"]) {
    it(`${name} stops checking codes once enough of them have been wrong`, async () => {
      const { database, ada, secret, call, refusals } = await signedIn();
      const wrong = wrongCode(secret);

      // Three of a million codes are right at any moment and a session can ask
      // as fast as a socket carries frames, so what stops a guess landing is
      // how many are looked at. The first few are only refused.
      let held: unknown;
      for (let attempt = 0; attempt < 8 && held === undefined; attempt += 1) {
        try {
          call(name, wrong);
          throw new Error("a wrong code was accepted");
        } catch (error) {
          expect(error).toBeInstanceOf(MethodError);
          if (/try again in/.test((error as MethodError).message)) held = error;
        }
      }
      expect(held).toBeInstanceOf(MethodError);
      expect((held as MethodError).code).toBe("refused");

      // While it is held the right code is not looked at either, which is the
      // point: it is the check that waits, not the answer.
      expect(() => call(name, totpCode(secret))).toThrow(/try again in/);
      expect(totpState(database, ada.id).enabled).toBe(true);

      // Counted against the account as a wrong second step at the door is, and
      // written where an operator will read it.
      const row = database.prepare("SELECT failed_signins FROM users WHERE id = ?").get(ada.id);
      expect(Number(row?.["failed_signins"])).toBeGreaterThanOrEqual(6);
      expect(refusals().some((detail) => detail.includes("wrong code"))).toBe(true);
      expect(refusals().some((detail) => detail.includes("too many wrong codes"))).toBe(true);
    });
  }

  it("does not hold one account's codes against another, or a few slips against anybody", async () => {
    const { database, ada, eve, secret, recovery, call } = await signedIn();
    const eveSecret = beginTotp(database, eve.id);
    confirmTotp(database, eve.id, totpCode(eveSecret, Date.now() - 60_000), Date.now() - 60_000);
    const wrong = wrongCode(secret);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      expect(() => call("account.totp.disable", wrong)).toThrow(MethodError);
    }

    // Eve's session is not ada's, whatever ada's has been doing.
    expect(call("account.totp.disable", totpCode(eveSecret), "eve")).toEqual({});
    expect(totpState(database, eve.id).enabled).toBe(false);
    expect(totpState(database, ada.id).enabled).toBe(true);
    expect(recovery).toHaveLength(10);
  });

  it("forgets the wrong ones once a right one arrives", async () => {
    const { secret, recovery, call } = await signedIn();
    const wrong = wrongCode(secret);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(() => call("account.totp.recovery", wrong)).toThrow(/not right/);
    }
    // A recovery code, since the authenticator's code for this step may be the
    // one that confirmed the factor a moment ago.
    const fresh = call("account.totp.recovery", recovery[0] ?? "") as { recoveryCodes: string[] };
    expect(fresh.recoveryCodes).toHaveLength(10);
    // Four more slips are four, not eight: the earlier run was cleared.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(() => call("account.totp.recovery", wrong)).toThrow(/not right/);
    }
  });
});

/* -------------------------------------------------------------- API tokens */

describe("API tokens", () => {
  it("identify their account with their limits, expire, and stop when revoked", async () => {
    const { database, ada, project } = await team();
    const made = createApiToken(database, ada.id, { name: "export", projects: [project.id], write: false, expiresAt: 2_000 }, 1_000);
    expect(made.token.startsWith("nlt_")).toBe(true);
    const seen = identifyApiToken(database, made.token, 1_500);
    expect(seen.kind).toBe("identified");
    if (seen.kind === "identified") {
      expect(seen.user.username).toBe("ada");
      expect(seen.limits).toEqual({ projects: [project.id], write: false });
    }
    expect(identifyApiToken(database, made.token, 2_000).kind).toBe("refused");
    expect(identifyApiToken(database, "nlt_nothing", 1_500).kind).toBe("refused");

    const forever = createApiToken(database, ada.id, { name: "ci", write: true });
    expect(listApiTokens(database, ada.id).map((row) => row.name).sort()).toEqual(["ci", "export"]);
    expect(revokeApiToken(database, ada.id, forever.record.id)).toBe(true);
    expect(identifyApiToken(database, forever.token).kind).toBe("refused");
  });
});

describe("cutting an account off", () => {
  /** An account holding one API token that works. */
  async function holding() {
    const context = await team();
    const { token } = createApiToken(context.database, context.eve.id, { name: "ci", write: true });
    expect(identifyApiToken(context.database, token).kind).toBe("identified");
    return { ...context, token };
  }

  it("takes its API tokens when its tokens are revoked", async () => {
    const { database, eve, token } = await holding();
    revokeUserTokens(database, "eve");
    // The operation for a credential that has got out. A token somebody made
    // while they had the account is exactly such a credential.
    expect(identifyApiToken(database, token).kind).toBe("refused");
    expect(listApiTokens(database, eve.id)).toEqual([]);
  });

  it("takes its API tokens when it is disabled, and does not hand them back when it is enabled", async () => {
    const { database, eve, token } = await holding();
    disableUser(database, "eve");
    enableUser(database, "eve");
    expect(identifyApiToken(database, token).kind).toBe("refused");
    expect(listApiTokens(database, eve.id)).toEqual([]);
  });

  it("takes its API tokens when its password is set from a reset link", async () => {
    const { database, eve, ada, token } = await holding();
    const link = createPasswordReset(database, eve.id, ada.id);
    expect((await usePasswordReset(database, hasher, link.token, "a brand new long password")).kind).toBe("done");
    expect(identifyApiToken(database, token).kind).toBe("refused");
    expect(listApiTokens(database, eve.id)).toEqual([]);
  });

  it("leaves everybody else's API tokens alone", async () => {
    const { database, ada, token } = await holding();
    const other = createApiToken(database, ada.id, { name: "export", write: false });
    revokeUserTokens(database, "eve");
    expect(identifyApiToken(database, token).kind).toBe("refused");
    expect(identifyApiToken(database, other.token).kind).toBe("identified");
  });

  it("takes its API tokens when it is deleted", async () => {
    const { database, eve, token } = await holding();
    deleteUser(database, "eve");
    expect(identifyApiToken(database, token).kind).toBe("refused");
    expect(listApiTokens(database, eve.id)).toEqual([]);
  });
});

/* ---------------------------------------------------------------- the gate */

describe("gateCall", () => {
  it("keeps a token to reading, to its projects, and off the management plane", async () => {
    const { database, ada, project, other } = await team();
    const limits = { projects: [project.id], write: false };
    expect(gateCall(database, ada, limits, "admin.users.list", {})).toMatch(/management plane/);
    expect(gateCall(database, ada, limits, "account.tokens.create", {})).toMatch(/management plane/);
    expect(gateCall(database, ada, limits, "todos.create", { project: project.id })).toMatch(/reads only/);
    expect(gateCall(database, ada, limits, "todos.list", { project: other.id })).toMatch(/does not reach/);
    expect(gateCall(database, ada, limits, "todos.list", { project: "harbour" })).toBeUndefined();
    expect(gateCall(database, ada, { write: true }, "todos.create", { project: other.id })).toBeUndefined();
  });

  it("holds an account without a second factor to setting one up while it is required", async () => {
    const { database, ada, project } = await team();
    expect(gateCall(database, ada, undefined, "todos.list", { project: project.id })).toBeUndefined();
    setPolicy(database, REQUIRE_TWO_FACTOR, "on");
    expect(gateCall(database, ada, undefined, "todos.list", { project: project.id })).toMatch(/two-step/);
    expect(gateCall(database, ada, undefined, "account.totp.begin", {})).toBeUndefined();
    const secret = beginTotp(database, ada.id);
    confirmTotp(database, ada.id, totpCode(secret));
    expect(gateCall(database, ada, undefined, "todos.list", { project: project.id })).toBeUndefined();
  });

  it("holds an API token to the second factor its account is required to have", async () => {
    // The requirement was asked of every session but one opened with an API
    // token, so a token made before the rule was turned on - or before the
    // account's second factor was reset - went on working without one.
    const { database, ada, project } = await team();
    const limits = { write: true };
    expect(gateCall(database, ada, limits, "todos.list", { project: project.id })).toBeUndefined();
    setPolicy(database, REQUIRE_TWO_FACTOR, "on");
    expect(gateCall(database, ada, limits, "todos.list", { project: project.id })).toMatch(/two-step/);
    expect(gateCall(database, ada, limits, "topic.subscribe.list", undefined)).toMatch(/two-step/);
    // What a token may never call is still said first: it cannot set a second factor up either.
    expect(gateCall(database, ada, limits, "account.totp.begin", {})).toMatch(/management plane/);
    const secret = beginTotp(database, ada.id);
    confirmTotp(database, ada.id, totpCode(secret));
    expect(gateCall(database, ada, limits, "todos.list", { project: project.id })).toBeUndefined();
  });

  it("finds an archived project however its id is written", async () => {
    // The gate looked the reference up as it was written and the handler
    // lowercases an id, so an id in capitals was a project to the handler and
    // nothing to the gate: a write into an archived project.
    const { database, ada, project } = await team();
    database.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(Date.now(), project.id);
    expect(gateCall(database, ada, undefined, "todos.create", { project: project.id.toUpperCase() })).toMatch(/archived/);
    expect(gateCall(database, ada, undefined, "todos.create", { project: "harbour" })).toMatch(/archived/);
    // And a token's reach is asked of the project the reference names, the same way.
    const limits = { projects: [project.id], write: false };
    expect(gateCall(database, ada, limits, "todos.list", { project: project.id.toUpperCase() })).toBeUndefined();
  });

  it("says archived, or out of a token's reach, only of a project the account can see", async () => {
    // Either sentence is said before the handler has asked whether the caller
    // has any role in the project, so each told anybody who cared to name one
    // that it is there - and of an archived one, that it is archived.
    const { database, ada, eve, project, other } = await team();
    removeProjectMember(database, project.id, eve.id);
    database.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(Date.now(), project.id);

    for (const reference of [project.id, "harbour", newProjectId(), "no-such-project"]) {
      expect({ reference, said: gateCall(database, eve, undefined, "todos.create", { project: reference }) }).toEqual({ reference, said: undefined });
      expect({ reference, said: gateCall(database, eve, { projects: [other.id], write: true }, "todos.create", { project: reference }) }).toEqual({ reference, said: undefined });
    }
    // Somebody in the project is still told what is in the way.
    expect(gateCall(database, ada, undefined, "todos.create", { project: project.id })).toMatch(/archived/);
    expect(gateCall(database, ada, { projects: [other.id], write: true }, "todos.list", { project: project.id })).toMatch(/does not reach/);
  });

  it("makes an archived project read-only but lets it be restored", async () => {
    const { database, ada, project } = await team();
    database.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(Date.now(), project.id);
    expect(gateCall(database, ada, undefined, "todos.create", { project: project.id })).toMatch(/archived/);
    expect(gateCall(database, ada, undefined, "todos.list", { project: project.id })).toBeUndefined();
    expect(gateCall(database, ada, undefined, "projects.restore", { project: project.id })).toBeUndefined();
  });
});

/* ------------------------------------------------------- a token's reach */

describe("an API token that names its projects", () => {
  it("has no role in any other project, whatever its account has, and is told of none", async () => {
    // The token's list was asked about in one place, of one parameter called
    // `project`. Anything that reached a project another way - a thread's id, a
    // list across projects, a name - was answered by what the account may do.
    const { database, ada, eve, project, other } = await team();
    const scoped = { ...ada, reach: new Set([project.id]) };

    expect(projectRole(database, project.id, scoped)).toBe("owner");
    expect(projectRole(database, other.id, scoped)).toBeUndefined();
    expect(maySeeProject(database, other.id, scoped)).toBe(false);
    expect(editableAreas(database, other.id, scoped)).toEqual([]);
    expect(mayOpenRepository(database, other.id, scoped)).toBe(false);
    expect(repositoryRefusalOf(database, other.id, scoped)).toBe("no-role");
    expect([...visibleProjectIds(database, scoped)]).toEqual([project.id]);
    expect([...repositoryProjectIds(database, scoped)]).toEqual([project.id]);
    // The account itself is as it was.
    expect(projectRole(database, other.id, ada)).toBe("owner");
    expect([...visibleProjectIds(database, ada)].sort()).toEqual([project.id, other.id].sort());

    // An operator owns every project with or without a row, and an operator's token is kept to its list all the same.
    const operator = { ...eve, groups: ["admin"] };
    const scopedOperator = { ...operator, reach: new Set([project.id]) };
    expect(projectRole(database, other.id, operator)).toBe("owner");
    expect(projectRole(database, other.id, scopedOperator)).toBeUndefined();
    expect(projectRole(database, project.id, scopedOperator)).toBe("owner");
    expect([...visibleProjectIds(database, scopedOperator)]).toEqual([project.id]);
    expect([...repositoryProjectIds(database, scopedOperator)]).toEqual([project.id]);
  });

  it("is offered no other project to join, and shown no request about one", async () => {
    const { database, ada, eve, project, other } = await team();
    removeProjectMember(database, project.id, eve.id);
    removeProjectMember(database, other.id, eve.id);
    createAccessRequest(database, eve, { kind: "project", projectId: project.id, role: "editor", areas: undefined });
    createAccessRequest(database, eve, { kind: "project", projectId: other.id, role: "editor", areas: undefined });

    // eve, whole: two projects to ask about, and her two requests.
    expect(discoverableProjects(database, eve, 10).map((one) => one.name)).toEqual(["harbour", "lighthouse"]);
    expect(listAccessRequests(database, eve, { all: false, limit: 10 }).mine).toHaveLength(2);
    // A token of hers kept to one project: nothing to find, and only what is about that project.
    const scopedEve = { ...eve, reach: new Set([project.id]) };
    expect(discoverableProjects(database, scopedEve, 10)).toEqual([]);
    expect(listAccessRequests(database, scopedEve, { all: false, limit: 10 }).mine.map((one) => one.projectId)).toEqual([project.id]);

    // ada decides both; a token of hers kept to one decides that one's.
    expect(listAccessRequests(database, ada, { all: false, limit: 10 }).toDecide).toHaveLength(2);
    const scopedAda = { ...ada, reach: new Set([other.id]) };
    expect(listAccessRequests(database, scopedAda, { all: false, limit: 10 }).toDecide.map((one) => one.projectId)).toEqual([other.id]);
    const scopedOperator = { ...ada, groups: ["admin"], reach: new Set([other.id]) };
    expect(listAccessRequests(database, scopedOperator, { all: false, limit: 10 }).toDecide.map((one) => one.projectId)).toEqual([other.id]);
  });
});

/* ------------------------------------------------------------- reset links */

describe("password reset links", () => {
  it("work once, within a day, and refuse a weak password", async () => {
    const { database, eve, ada } = await team();
    const now = 1_700_000_000_000;
    const link = createPasswordReset(database, eve.id, ada.id, now);
    expect(resetTarget(database, link.token, now)?.username).toBe("eve");
    expect(resetTarget(database, link.token, link.expiresAt)).toBeUndefined();
    expect((await usePasswordReset(database, hasher, link.token, "short", now)).kind).toBe("weak");
    expect((await usePasswordReset(database, hasher, link.token, "a brand new long password", now)).kind).toBe("done");
    expect((await usePasswordReset(database, hasher, link.token, "a brand new long password", now)).kind).toBe("gone");
  });

  it("spends an earlier link when a new one is made", async () => {
    const { database, eve } = await team();
    const first = createPasswordReset(database, eve.id, undefined);
    const second = createPasswordReset(database, eve.id, undefined);
    expect(resetTarget(database, first.token)).toBeUndefined();
    expect(resetTarget(database, second.token)?.username).toBe("eve");
  });
});

/* ------------------------------------------------------------ audit filter */

describe("audit filters", () => {
  it("filter by account, words, outcome and time", async () => {
    const { database } = await team();
    recordDecision(database, { username: "ada", resource: "project:harbour", allowed: true, detail: "archived", at: 1_000 });
    recordDecision(database, { username: "eve", resource: "project:harbour", allowed: false, detail: "write refused", at: 2_000 });
    recordDecision(database, { username: "eve", resource: "account:eve", allowed: true, detail: "reset link made", at: 3_000 });
    const names = (query: Parameters<typeof pageDecisions>[1]) => pageDecisions(database, query).decisions.map((row) => row.detail);
    expect(names({ limit: 10, username: "eve" })).toEqual(["reset link made", "write refused"]);
    expect(names({ limit: 10, action: "HARBOUR" })).toEqual(["write refused", "archived"]);
    expect(names({ limit: 10, allowed: false })).toEqual(["write refused"]);
    expect(names({ limit: 10, since: 2_000, until: 3_000 })).toEqual(["write refused"]);
    expect(names({ limit: 10, action: "100%_" })).toEqual([]);
  });
});

/* --------------------------------------------------------------------- tar */

describe("tar", () => {
  it("round-trips files, directories, long names and streamed bodies", async () => {
    const root = await temporaryRoot();
    const source = join(root, "source.bin");
    await writeFile(source, Buffer.alloc(70_000, 7));
    const long = `${"deep/".repeat(30)}file.txt`;
    const entries: TarEntry[] = [
      { name: "empty", size: 0, directory: true },
      { name: "a.txt", size: 5, body: Buffer.from("hello") },
      { name: long, size: 3, body: Buffer.from("far") },
      { name: "big.bin", size: 70_000, body: () => (async function* () { yield await readFile(source); })() },
    ];
    const archive = join(root, "out.tar.gz");
    await writeTarGzFile(entries, archive);
    const target = join(root, "unpacked");
    const result = await extractTarGz(archive, target);
    expect(result).toMatchObject({ files: 3, skipped: 0 });
    expect(await readFile(join(target, "a.txt"), "utf-8")).toBe("hello");
    expect(await readFile(join(target, long), "utf-8")).toBe("far");
    expect((await readFile(join(target, "big.bin"))).length).toBe(70_000);
    expect(await readdir(join(target, "empty"))).toEqual([]);
  });

  it("never writes outside the target", async () => {
    const root = await temporaryRoot();
    expect(safeTarget(root, "../escape")).toBeUndefined();
    expect(safeTarget(root, "/etc/passwd")).toBeUndefined();
    expect(safeTarget(root, "a/../../b")).toBeUndefined();
    expect(safeTarget(root, "a/b")).toBe(join(root, "a/b"));
    const archive = join(root, "evil.tar.gz");
    await writeTarGzFile([{ name: "../escape.txt", size: 1, body: Buffer.from("x") }, { name: "ok.txt", size: 1, body: Buffer.from("y") }], archive);
    const target = join(root, "inside");
    const result = await extractTarGz(archive, target);
    expect(result).toMatchObject({ files: 1, skipped: 1 });
    await expect(readFile(join(root, "escape.txt"))).rejects.toThrow();
  });
});

/* -------------------------------------------------------- backup / restore */

describe("backups", () => {
  it("take, list, prune and restore a root, refusing while a server runs", async () => {
    const { root, database } = await team();
    await mkdir(join(root, "repos", "harbour"), { recursive: true });
    await writeFile(join(root, "repos", "harbour", "HEAD"), "ref: main\n");
    const first = await createBackup(root, database, 1_000);
    const second = await createBackup(root, database, 2_000);
    expect(first.size).toBeGreaterThan(0);
    expect((await listBackups(root)).map((row) => row.name)).toEqual([second.name, first.name]);
    expect(await pruneBackups(root, 1)).toBe(1);
    expect((await listBackups(root)).map((row) => row.name)).toEqual([second.name]);

    const archive = join(root, "backups", second.name);
    const elsewhere = join(await temporaryRoot(), "restored");
    const done = await restoreBackup(archive, elsewhere, false);
    expect(done.kind).toBe("restored");
    expect(await readFile(join(elsewhere, "repos", "harbour", "HEAD"), "utf-8")).toBe("ref: main\n");

    const again = await restoreBackup(archive, elsewhere, false);
    expect(again).toMatchObject({ kind: "refused" });
    // Another live process, standing in for the server: restore ignores a pid
    // file naming its own pid, which in a container is a stopped server's pid 1.
    await writeFile(join(elsewhere, PID_FILE), `${process.ppid}\n`);
    const running = await restoreBackup(archive, elsewhere, true);
    expect(running.kind === "refused" && running.reason).toMatch(/running/);
    await writePidFile(elsewhere);
    const ourselves = await restoreBackup(archive, elsewhere, true);
    expect(ourselves.kind).toBe("restored");
  });

  it("restores a root from one of its own backups, moving what was there inside it", async () => {
    const { root, database } = await team();
    await mkdir(join(root, "repos", "harbour"), { recursive: true });
    await writeFile(join(root, "repos", "harbour", "HEAD"), "ref: main\n");
    const made = await createBackup(root, database, 1_000);
    databases.splice(databases.indexOf(database), 1);
    database.close();
    await writeFile(join(root, "repos", "harbour", "HEAD"), "ref: broken\n");

    const archive = join(root, "backups", made.name);
    expect(await restoreBackup(archive, root, false)).toMatchObject({ kind: "refused" });
    const done = await restoreBackup(archive, root, true, 5_000);
    expect(done.kind).toBe("restored");
    const aside = done.kind === "restored" ? done.movedAside : undefined;
    expect(aside).toBe(join(root, "before-restore-19700101-000005"));
    expect(await readFile(join(root, "repos", "harbour", "HEAD"), "utf-8")).toBe("ref: main\n");
    expect(await readFile(join(aside!, "repos", "harbour", "HEAD"), "utf-8")).toBe("ref: broken\n");
    expect(await readFile(join(aside!, "backups", made.name))).toBeTruthy();

    const reopened = await openMigratedDatabase(identityLayout(root).databasePath);
    databases.push(reopened);
    const next = await createBackup(root, reopened, 9_000);
    const names: string[] = [];
    const sink = createGunzip();
    sink.on("data", (chunk: Buffer) => names.push(chunk.toString("latin1")));
    const ended = new Promise((resolve) => sink.on("end", resolve));
    sink.end(await readFile(join(root, "backups", next.name)));
    await ended;
    expect(names.join("")).toContain("repos/harbour/HEAD");
    expect(names.join("")).not.toContain("before-restore-");
  });

  it("exports a project without secrets", async () => {
    const { root, database, project } = await team();
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    const gunzip = sink.pipe(createGunzip());
    gunzip.on("data", (chunk: Buffer) => chunks.push(chunk));
    const ended = new Promise((resolve) => gunzip.on("end", resolve));
    await exportProject(root, database, project.id, sink);
    await ended;
    const text = Buffer.concat(chunks).toString("utf-8");
    expect(text).toContain("README.txt");
    expect(text).toContain('"format": "nlteam-project"');
    expect(text).not.toMatch(/token_hash|password_hash/);
  });

  it("exports only the project's comments, replies and suggestions through their threads", async () => {
    const { root, database, ada, eve, project, other } = await team();
    // Both projects have the same authors and anchor. Only the thread identifies the project.
    const conversations = [project, other].map(({ id, name }) => {
      const { thread } = createThread(database, {
        projectId: id,
        anchor: { document: "story.json", element: "opening", revision: "v1" },
        kind: "suggestion",
        createdBy: ada.id,
        body: `Opening in ${name}`,
        suggestion: JSON.stringify({ replace: name }),
        clientId: `open-${name}`,
        now: 100,
      });
      const { comment } = addComment(database, {
        threadId: thread.id, authorId: eve.id, body: "Draft", clientId: `reply-${name}`, now: 100,
      });
      editComment(database, comment.id, `Reply in ${name}`, JSON.stringify({ insert: name }), 200);
      const withdrawn = addComment(database, { threadId: thread.id, authorId: ada.id, body: "Withdrawn", now: 300 });
      deleteComment(database, withdrawn.comment.id, 400);
      return thread;
    });

    for (const thread of conversations) {
      const archive = join(root, `${thread.projectId}.tar.gz`);
      const target = join(root, thread.projectId);
      await exportProject(root, database, thread.projectId, createWriteStream(archive), 500);
      await extractTarGz(archive, target);
      const data = JSON.parse(await readFile(join(target, "project.json"), "utf-8"));
      expect(data).toMatchObject({ format: "nlteam-project", version: 1, exportedAt: 500 });
      expect(data.tables.projects).toEqual([expect.objectContaining({ id: thread.projectId })]);
      expect(data.tables.threads).toEqual([database.prepare("SELECT * FROM threads WHERE id = ?").get(thread.id)]);
      const comments = database.prepare("SELECT * FROM comments WHERE thread_id = ? ORDER BY created_at, rowid").all(thread.id);
      expect(comments).toHaveLength(3);
      expect.soft(data.tables.comments).toEqual(comments);
    }
  });

  /** A project's export, as the tables its project.json holds. */
  async function exported(root: string, database: DatabaseSync, projectId: string): Promise<{ tables: Record<string, Array<Record<string, unknown>>>; text: string }> {
    const archive = join(root, `${projectId}.tar.gz`);
    const target = join(root, `${projectId}-export`);
    await exportProject(root, database, projectId, createWriteStream(archive), 500);
    await extractTarGz(archive, target);
    const text = await readFile(join(target, "project.json"), "utf-8");
    return { tables: (JSON.parse(text) as { tables: Record<string, Array<Record<string, unknown>>> }).tables, text };
  }

  it("leaves out of a project's export what is one account's alone", async () => {
    // The export is its owner's to download, and it took every row that named the project: so an
    // owner was handed the to-dos other members had kept private, which this server answers to
    // their owner and nobody else, and what it had told each of them, and what each was watching.
    const { root, database, ada, eve, project } = await team();
    createTodo(database, eve, { title: "Eve's private errand", projectId: project.id }, 100);
    createTodo(database, eve, { title: "Record the harbour bell", projectId: project.id, visibility: "project" }, 100);
    recordActivity(database, { accountId: eve.id, projectId: project.id, kind: "todo-done", ref: "x", summary: "Eve's private errand", private: true });
    recordActivity(database, { accountId: eve.id, projectId: project.id, kind: "thread", ref: "t1", summary: "a thread everybody saw" });
    notify(database, [eve.id], { kind: "mention", projectId: project.id, ref: "t1", actorId: ada.id, summary: "a word for Eve alone" });
    setWatch(database, eve.id, project.id, "scene:the-one-eve-watches", true);
    database.prepare("INSERT INTO watch_touched (project_id, scope, account_id, at) VALUES (?, ?, ?, ?)").run(project.id, "scene:the-one-eve-watches", ada.id, 100);

    const { tables, text } = await exported(root, database, project.id);

    expect(tables["todos"]?.map((row) => row["title"])).toEqual(["Record the harbour bell"]);
    expect(tables["activity"]?.map((row) => row["summary"])).toContain("a thread everybody saw");
    expect(tables["activity"]?.every((row) => row["private"] === 0)).toBe(true);
    expect(Object.keys(tables)).not.toEqual(expect.arrayContaining(["notifications"]));
    expect(tables["notifications"]).toBeUndefined();
    expect(tables["watches"]).toBeUndefined();
    expect(tables["watch_touched"]).toBeUndefined();
    for (const kept of ["private errand", "a word for Eve alone", "the-one-eve-watches"]) {
      expect(text, kept).not.toContain(kept);
    }
    // What the project's members share is all still there.
    expect(tables["project_members"]?.map((row) => row["user_id"]).sort()).toEqual([ada.id, eve.id].sort());
  });

  it("gives a webhook's address as where it is and not what opens it, and keeps to the project's own", async () => {
    // A chat service's webhook address is the credential for posting to it: the token is its path.
    const { root, database, ada, project } = await team();
    const hook = createWebhook(database, ada, {
      projectId: project.id,
      url: "https://hooks.chat.example:8443/services/T000/the-token-in-the-path?key=and-in-the-query",
      format: "json",
      events: ["commit"],
    });
    // One an operator made for every project. Its deliveries name this project and are not this project's.
    const everybodys = createWebhook(database, ada, { url: "https://ops.example/hook/the-operators-token", format: "json", events: ["commit"] });
    const event = { type: "commit", projectId: project.id, summary: "ada committed: tidy chapter 3" } as const;
    const delivered = recordWebhookDelivery(database, hook, event);
    recordWebhookDelivery(database, everybodys, event);

    const { tables, text } = await exported(root, database, project.id);

    expect(tables["webhooks"]).toEqual([expect.objectContaining({ id: hook.id, url: "https://hooks.chat.example:8443" })]);
    expect(tables["webhook_deliveries"]).toEqual([expect.objectContaining({ id: delivered.id, webhook_id: hook.id, summary: event.summary })]);
    expect(Object.keys(tables["webhook_deliveries"]?.[0] ?? {})).not.toContain("signature");
    for (const kept of ["the-token-in-the-path", "and-in-the-query", "the-operators-token", "ops.example", hook.secret, everybodys.secret, everybodys.id, delivered.signature]) {
      expect(text, kept).not.toContain(kept);
    }
  });

  it("exports no table that has not been given a rule, whatever it says it is about", async () => {
    const { root, database, eve, project } = await team();
    // Tomorrow's table, with the one column that used to be all it took.
    database.exec("CREATE TABLE diaries (id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, account_id TEXT NOT NULL, body TEXT NOT NULL) STRICT");
    database.prepare("INSERT INTO diaries (project_id, account_id, body) VALUES (?, ?, ?)").run(project.id, eve.id, "what Eve wrote to herself");

    const { tables, text } = await exported(root, database, project.id);

    expect(tables["diaries"]).toBeUndefined();
    expect(text).not.toContain("what Eve wrote to herself");
  });

  it("has decided about every table this server keeps, so that a new one is a question and not an export", async () => {
    // When this fails a table has been added: give it a rule in PROJECT_EXPORT, or a reason in
    // PROJECT_EXPORT_LEFT_OUT. Until then it is left out, which is the safe way round.
    const { database } = await team();
    const kept = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((table) => table.name);

    expect([...Object.keys(PROJECT_EXPORT), ...Object.keys(PROJECT_EXPORT_LEFT_OUT)].sort()).toEqual(kept.sort());
    for (const reason of Object.values(PROJECT_EXPORT_LEFT_OUT)) {
      expect(reason.length).toBeGreaterThan(10);
    }
  });

  it("still exports everything a project's members share", async () => {
    // A row in each table the export has a rule for, by the plainest means, so that a rule that
    // selects nothing (a misspelt column, a clause that is never true) is seen here.
    const { root, database, ada, eve, project } = await team();
    createTodo(database, eve, { title: "Record the harbour bell", projectId: project.id, visibility: "project" }, 100);
    recordActivity(database, { accountId: eve.id, projectId: project.id, kind: "thread", ref: "t1", summary: "a thread everybody saw" });
    const { thread } = createThread(database, { projectId: project.id, anchor: { document: "story.json", element: "opening", revision: "v1" }, kind: "comment", createdBy: ada.id, body: "Opening", now: 100 });
    const hook = createWebhook(database, ada, { projectId: project.id, url: "https://hooks.chat.example/x", format: "json", events: ["commit"] });
    recordWebhookDelivery(database, hook, { type: "commit", projectId: project.id, summary: "ada committed" });
    const insert = (table: string, row: Record<string, string | number | null>) =>
      database.prepare(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
    insert("overlay", { id: "o1", project_id: project.id, revision: "v1", kind: "mark", body: "{}", author_id: ada.id, created_at: 1, updated_at: 1 });
    insert("reviews", { id: "r1", project_id: project.id, reviewer_id: eve.id, to_revision: "v1", title: "Chapter 3", status: "open", created_at: 1, updated_at: 1 });
    insert("milestones", { id: "m1", project_id: project.id, name: "Demo", revision: "v1", created_at: 1 });
    insert("doc_effects", { project_id: project.id, seq: 1, client_id: "c1", by_label: "ada", document: "story.json", op: "{}", at: 1 });
    insert("doc_snapshots", { project_id: project.id, seq: 1, at: 1 });
    insert("doc_versions", { project_id: project.id, revision: "v1", seq: 1, from_seq: 0, auto: 0, participants: "[]", at: 1 });
    insert("chat_messages", { project_id: project.id, author_id: ada.id, body: "hello", at: 1 });
    insert("access_requests", { kind: "project", project_id: project.id, user_id: eve.id, role: "editor", at: 1 });
    insert("approvals", { project_id: project.id, target: "scene:1", status: "approved", at: 1 });
    insert("approval_history", { project_id: project.id, target: "scene:1", status: "approved", at: 1 });
    insert("asset_locks", { project_id: project.id, asset_id: "a1", holder_id: ada.id, at: 1, expires_at: 2 });
    insert("attachments", { id: "p1", project_id: project.id, type: "png", size: 1, created_at: 1 });
    insert("builds", { id: "b1", project_id: project.id, name: "Demo", file: "demo.zip", size: 1, sha256: "00", created_at: 1 });
    insert("glossary", { id: "g1", project_id: project.id, term: "harbour", created_at: 1, updated_at: 1 });
    insert("voice_lines", { project_id: project.id, locale: "en", line: "l1", status: "recorded", updated_at: 1 });
    insert("reactions", { project_id: project.id, target_kind: "chat", target_id: "1", account_id: eve.id, emoji: "+1", at: 1 });
    insert("share_links", { id: "s1", project_id: project.id, token_hash: "a-token-hash", label: "For the press", scope: "project", revision: "v1", created_at: 1 });

    const { tables, text } = await exported(root, database, project.id);

    expect(Object.keys(tables).sort()).toEqual(Object.keys(PROJECT_EXPORT).sort());
    expect(tables["comments"]).toHaveLength(1);
    expect(tables["threads"]).toEqual([database.prepare("SELECT * FROM threads WHERE id = ?").get(thread.id)]);
    expect(tables["share_links"]).toEqual([expect.objectContaining({ id: "s1", label: "For the press" })]);
    expect(text).not.toContain("a-token-hash");
  });

  it("parses backup and restore on the command line", () => {
    expect(parseArgs(["backup", "--root", "/srv/team"])).toMatchObject({ kind: "backup", root: "/srv/team" });
    expect(parseArgs(["restore", "--root", "/srv/team", "b.tar.gz", "--force"])).toMatchObject({
      kind: "restore",
      root: "/srv/team",
      archive: "b.tar.gz",
      force: true,
    });
    expect(parseArgs(["restore", "--root", "/srv/team"])).toMatchObject({ kind: "error" });
  });
});

/* ----------------------------------------------------------------- storage */

describe("storage quota", () => {
  it("counts builds against the quota and warns near it", async () => {
    const { database, ada, project } = await team();
    expect(storageView(database, project.id).quotaBytes).toBeUndefined();
    expect(storageRoom(database, project.id)).toBe(Number.POSITIVE_INFINITY);
    setPolicy(database, STORAGE_QUOTA_MB, "1");
    setPolicy(database, BUILD_LIMIT_MB, "5");
    recordBuild(database, { id: "b1", projectId: project.id, name: "one", file: "one.zip", size: 1_000_000, sha256: "x", uploadedBy: ada.id });
    const view = storageView(database, project.id);
    expect(view).toMatchObject({ usedBytes: 1_000_000, buildBytes: 1_000_000, quotaBytes: 1024 * 1024, nearlyFull: true, full: false });
    expect(storageRoom(database, project.id)).toBe(1024 * 1024 - 1_000_000);
  });
});

/* -------------------------------------------------------------------- LDAP */

describe("LDAP", () => {
  it("encodes a simple bind and reads its result code", () => {
    const request = bindRequest("uid=ada,dc=example", "pw");
    expect(request[0]).toBe(0x30);
    expect(request.includes(Buffer.from("uid=ada,dc=example"))).toBe(true);
    // LDAPMessage { id 1, BindResponse { resultCode 49 (invalidCredentials), "", "" } }
    const refused = Buffer.from([0x30, 0x0c, 0x02, 0x01, 0x01, 0x61, 0x07, 0x0a, 0x01, 0x31, 0x04, 0x00, 0x04, 0x00]);
    expect(bindResult(refused)).toBe(49);
    expect(bindResult(refused.subarray(0, 6))).toBeUndefined();
    expect(bindResult(Buffer.from([0x04, 0x00]))).toBe(-1);
  });

  it("escapes a username placed in a DN", () => {
    expect(escapeDnValue("a,b=c")).toBe("a\\,b\\=c");
    expect(escapeDnValue("#x ")).toBe("\\#x\\ ");
    expect(bindDnFor("uid={username},ou=people", "ev,e")).toBe("uid=ev\\,e,ou=people");
  });
});

/* -------------------------------------------------------------------- OIDC */

describe("single sign-on", () => {
  const ISSUER = "https://id.example";
  function jwt(claims: Record<string, unknown>, key: ReturnType<typeof generateKeyPairSync>["privateKey"], kid = "k1"): string {
    const head = Buffer.from(JSON.stringify({ alg: "RS256", kid })).toString("base64url");
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signer = createSign("RSA-SHA256");
    signer.update(`${head}.${body}`);
    return `${head}.${body}.${signer.sign(key).toString("base64url")}`;
  }

  it("accepts a well-signed token and refuses a bad audience, nonce, expiry or signature", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: "jwk" }) as JsonWebKey), kid: "k1" };
    const keys = () => Promise.resolve([jwk]);
    const now = 1_700_000_000_000;
    const base = { iss: ISSUER, aud: "team", sub: "u1", nonce: "n1", iat: now / 1000, exp: now / 1000 + 300 };
    const expected = { issuer: ISSUER, audience: "team", nonce: "n1" };
    const good = await verifyIdToken(jwt(base, privateKey), expected, keys, now);
    expect(typeof good === "object" && good["sub"]).toBe("u1");
    expect(typeof (await verifyIdToken(jwt({ ...base, aud: "other" }, privateKey), expected, keys, now))).toBe("string");
    expect(typeof (await verifyIdToken(jwt({ ...base, nonce: "n2" }, privateKey), expected, keys, now))).toBe("string");
    expect(typeof (await verifyIdToken(jwt({ ...base, exp: now / 1000 - 600 }, privateKey), expected, keys, now))).toBe("string");
    const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    expect(typeof (await verifyIdToken(jwt(base, stranger), expected, keys, now))).toBe("string");
  });

  it("links an identity to an account by an address the provider verified, and makes none unless allowed", async () => {
    const { database } = await team();
    database.prepare("UPDATE users SET email = ? WHERE username = ?").run("eve@example.com", "eve");
    const byMail = await externalAccount(database, {
      provider: "oidc",
      subject: `${ISSUER}#1`,
      email: "EVE@example.com",
      emailVerified: true,
    });
    expect(byMail.kind === "matched" && byMail.user.username).toBe("eve");
    // Linked now: the same subject finds eve without an email.
    const again = await externalAccount(database, { provider: "oidc", subject: `${ISSUER}#1` });
    expect(again.kind === "matched" && again.user.username).toBe("eve");
    expect((await externalAccount(database, { provider: "oidc", subject: `${ISSUER}#2`, username: "zed" })).kind).toBe("unknown");
    expect(usernameFrom("Zed.Smith@example.com")).toBe("zed.smith");
  });

  it("never takes a provider's word for a username, or for an address it has not verified", async () => {
    const { database, ada } = await team();
    database.prepare("UPDATE users SET email = ? WHERE username = ?").run("ada@example.com", "ada");
    database.prepare("INSERT INTO user_groups (user_id, group_name) VALUES (?, 'admin')").run(ada.id);
    const linked = (): number =>
      Number(database.prepare("SELECT COUNT(*) AS n FROM sso_subjects").get()?.["n"]);

    // `preferred_username` is whatever the person typed into their profile at
    // the provider. Naming an operator there is not being that operator.
    const byName = await externalAccount(database, { provider: "oidc", subject: `${ISSUER}#mallory`, username: "ada" });
    expect(byName.kind).toBe("unknown");
    // An address the provider did not vouch for, with and without saying so.
    for (const emailVerified of [undefined, false]) {
      const byMail = await externalAccount(database, {
        provider: "oidc",
        subject: `${ISSUER}#mallory`,
        email: "ada@example.com",
        ...(emailVerified === undefined ? {} : { emailVerified }),
      });
      expect(byMail.kind).toBe("unknown");
    }
    expect(linked()).toBe(0);

    // Making accounts changes none of it: the name is taken, so none is made,
    // and the one that holds it is still not handed over.
    setPolicy(database, OIDC_CREATE, "on");
    const made = await externalAccount(database, {
      provider: "oidc",
      subject: `${ISSUER}#mallory`,
      username: "ada",
      email: "ada@example.com",
    });
    expect(made.kind).toBe("unknown");
    expect(linked()).toBe(0);
  });

  it("reads email_verified as true only when the id_token says exactly that", () => {
    const claims = { sub: "u1", email: "ada@example.com", preferred_username: "ada", name: "Ada" };
    expect(oidcIdentity(ISSUER, { ...claims, email_verified: true })).toEqual({
      provider: "oidc",
      subject: `${ISSUER}#u1`,
      username: "ada",
      email: "ada@example.com",
      emailVerified: true,
      displayName: "Ada",
    });
    expect(oidcIdentity(ISSUER, { ...claims, email_verified: "true" }).emailVerified).toBe(true);
    // Absent is not verified: OpenID Connect makes the claim optional, and a
    // provider that says nothing has vouched for nothing.
    for (const value of [undefined, false, "false", "TRUE", 1, "yes", null, {}]) {
      const read = oidcIdentity(ISSUER, value === undefined ? claims : { ...claims, email_verified: value });
      expect(read.emailVerified).toBe(false);
    }
  });

  it("still finds a directory's person by the name the directory checked", async () => {
    const { database } = await team();
    const first = await externalAccount(database, { provider: "ldap", subject: "eve", username: "eve" });
    expect(first.kind === "matched" && first.user.username).toBe("eve");
    expect(first.kind === "matched" && first.created).toBe(false);
  });

  it("refuses an account an operator has locked, for as long as the lock lasts", async () => {
    const { database } = await team();
    const eve = { provider: "oidc", subject: `${ISSUER}#eve` } as const;
    database.prepare("UPDATE users SET email = ? WHERE username = ?").run("eve@example.com", "eve");
    expect((await externalAccount(database, { ...eve, email: "eve@example.com", emailVerified: true })).kind).toBe("matched");

    // A lock is about the door, and this is a door: the password one already
    // refuses a locked account, and a provider's yes must not be a way round.
    lockUser(database, "eve");
    expect((await externalAccount(database, eve)).kind).toBe("disabled");
    expect((await externalAccount(database, { provider: "ldap", subject: "eve", username: "eve" })).kind).toBe("disabled");

    lockUser(database, "eve", Date.now() - 1);
    expect((await externalAccount(database, eve)).kind).toBe("matched");
    lockUser(database, "eve");
    unlockUser(database, "eve");
    expect((await externalAccount(database, eve)).kind).toBe("matched");
  });

  it("makes an account that is a member of nothing, where one an operator makes joins every project", async () => {
    const { database } = await team();
    const memberships = (userId: string): unknown[] =>
      database.prepare("SELECT role FROM project_members WHERE user_id = ?").all(userId).map((row) => row["role"]);
    setPolicy(database, OIDC_CREATE, "on");

    // Anybody the provider or the directory will vouch for gets an account
    // while that switch is on, so what one starts with is what a stranger gets.
    const signedOn = await externalAccount(database, { provider: "oidc", subject: `${ISSUER}#zed`, username: "zed" });
    const bound = await externalAccount(database, { provider: "ldap", subject: "yan", username: "yan" });
    for (const outcome of [signedOn, bound]) {
      expect(outcome.kind === "matched" && outcome.created).toBe(true);
      expect(memberships(outcome.kind === "matched" ? outcome.user.id : "")).toEqual([]);
    }

    // project.default_access is untouched for an account somebody chose to make.
    const made = await createUser(database, hasher, { username: "grace", password: PASSWORD });
    expect(memberships(made.id)).toEqual(["editor", "editor"]);
  });

  it("does not record an address the provider has not verified on an account it makes", async () => {
    const { database } = await team();
    setPolicy(database, OIDC_CREATE, "on");
    const made = await externalAccount(database, {
      provider: "oidc",
      subject: `${ISSUER}#zed`,
      username: "zed",
      email: "eve@example.com",
    });
    expect(made.kind === "matched" && made.created).toBe(true);
    // Kept, it would be found later by the real owner of that address signing
    // in with it verified, who would then be working inside zed's account.
    expect(made.kind === "matched" && made.user.email).toBeUndefined();

    const vouched = await externalAccount(database, {
      provider: "oidc",
      subject: `${ISSUER}#yan`,
      username: "yan",
      email: "yan@example.com",
      emailVerified: true,
    });
    expect(vouched.kind === "matched" && vouched.user.email).toBe("yan@example.com");
  });
});
