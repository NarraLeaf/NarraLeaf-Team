/**
 * This server's own state, read and changed by whoever administers it.
 *
 * Everything here answers a question about the server rather than about a
 * project: who has an account on it, what it is set to, what it signs with,
 * what it has been asked, and whether the server beside it is answering. Before
 * these existed the only way to ask any of them was to open the database with a
 * command line on the machine the server runs on, which is a thing exactly one
 * person can do and only while sitting somewhere particular.
 *
 * **The gate is on every call, not at sign-in.** Every handler below reads the
 * caller's groups as the call arrives — see {@link administered} — because the
 * whole of this server's claim about revocation is that it takes effect at once
 * rather than at expiry. A session that decided once, when it opened, whether
 * its account could administer would leave an account demoted an hour ago still
 * administering until it happened to reconnect, and that is the one place the
 * claim would be untrue.
 *
 * **The capability is announced to everybody, including the people it refuses.**
 * That is not an oversight, and it is worth saying because it reads like one.
 * `capabilities` is a statement about the build — it says this server can be
 * administered over the socket, so that a client knows the methods exist before
 * it calls one. Whether *this* caller may administer is a different question,
 * and it is already answered in the same `hello` frame by `account.operator`.
 * A client draws a management surface from the two together: the capability
 * says the surface can exist here, the account says whether to draw it. Hiding
 * the capability would fold two facts into one and give a client no way to tell
 * "this server is too old to be administered over the socket" from "you are not
 * an operator" — which are different sentences to show a person, and only one of
 * them is about them.
 *
 * **Nothing here is turned off by the collaboration switch.** A deployment whose
 * operator has closed it announces `admin` as before and answers every method
 * below as before: what that switch stops is this server being worked on, not
 * its being administered — and `admin.settings.set` is the way back from it, so
 * a family that went with the rest would be a switch nobody could unflip over
 * this protocol. See src/team/collaboration.ts.
 *
 * **Every write answers with the record it changed**, never with an
 * acknowledgement: the account as {@link adminUserBody} builds it, the setting
 * as the settings list carries it, the keys as the key list carries them. A
 * panel that has just changed a row wants that row, and a bare `{}` would send
 * every one of them back to re-read a page to find out what it had just done.
 *
 * **Nothing here is done twice.** Every write takes an optional `clientId` and
 * is keyed by the account, the method and that id together — see
 * src/identity/writes.ts, which says why the method is part of the key and why
 * an id is remembered for a day rather than for ever. And a write that changed
 * nothing announces nothing: enabling an account that is already enabled is the
 * state the caller asked for, so it is answered and not published, exactly as
 * `projects.create` answers a repeat.
 *
 * The operations themselves are the ones the command line makes, called here
 * rather than written a second time, so that what a username may be and what
 * happens to a disabled account are answered in one place for both.
 */
import type { DatabaseSync } from "node:sqlite";

import { pageDecisions, recordDecision } from "../../identity/audit.js";
import { createBackup, lastScheduledBackup, listBackups, pruneBackups, type ScheduledBackup } from "../../backup.js";
import { buildLimitBytes, storageView } from "../../collab/builds.js";
import { createPasswordReset } from "../../identity/resets.js";
import { removeTotp } from "../../identity/totp.js";
import { listProjects } from "../../projects/registry.js";
import {
  accountPolicyView,
  deletePolicyTemplate,
  findPolicyTemplate,
  listPolicyTemplates,
  parsePolicy,
  POLICY_DESCRIPTION_LIMIT,
  POLICY_NAME_LIMIT,
  PolicyRefusal,
  policyLabels,
  savePolicyTemplate,
  setAccountPolicy,
  type PolicyAssignment,
} from "../../identity/accountPolicy.js";
import { adminUserBody } from "../../identity/answers.js";
import { SigningKeyRetirementError, type KeyStore } from "../../identity/keys.js";
import { defaultPasswordHasher } from "../../identity/passwords.js";
import { plainAddress, sendMail, smtpSettings } from "../../collab/smtp.js";
import {
  COLLABORATION_KEY,
  InvalidCollaborationModeError,
  InvalidPublishLineageError,
  InvalidServerNameError,
  InvalidSettingError,
  isLifetimeKey,
  PUBLISH_LINEAGE_KEY,
  PROJECT_CREATE_KEY,
  PROJECT_DELETE_KEY,
  PROJECT_ACCESS_KEY,
  DOCUMENT_RETENTION_KEY,
  setProjectCreators,
  setProjectDeleters,
  setProjectAccess,
  setRetentionDays,
  storedRetentionDays,
  InvalidProjectCreatorsError,
  InvalidProjectDeletersError,
  InvalidProjectAccessError,
  InvalidDocumentRetentionError,
  SERVER_NAME_KEY,
  isAccent,
  setBrandAccent,
  isSigninLayout,
  setSigninLayout,
  setWatermark,
  storedSigninLook,
  storedWatermark,
  WATERMARK_TEXT_LIMIT,
  storedBrand,
  setCollaboration,
  setPublishLineage,
  setServerName,
  setTokenLifetime,
} from "../../identity/settings.js";
import { DisabledAccountError, mintToken } from "../../identity/tokens.js";
import {
  ADMIN_ROLE,
  countEnabledAdmins,
  createUser,
  DEFAULT_ROLE,
  deleteUser,
  disableUser,
  DISPLAY_NAME_LIMIT,
  DISPLAY_NAME_REFUSAL,
  EMAIL_LIMIT,
  EMAIL_REFUSAL,
  enableUser,
  findUser,
  InvalidDisplayNameError,
  InvalidEmailError,
  InvalidRoleError,
  InvalidUsernameError,
  isLocked,
  isOperator,
  lockUser,
  pageUsers,
  PROJECT_CREATOR_ROLE,
  revokeUserTokens,
  setAdmin,
  setProjectCreator,
  unlockUser,
  updateUserProfile,
  UsernameTakenError,
  WeakPasswordError,
  type UserRecord,
} from "../../identity/users.js";
import {
  findWrite,
  recordWrite,
  type RecordedWrite,
  type WriteKey,
} from "../../identity/writes.js";
import { readDuration } from "../../duration.js";
import { settingKeyOf, settingRows } from "../../view.js";
import {
  BACKUP_EVERY_HOURS,
  BACKUP_KEEP,
  InvalidPolicyError,
  policyNamed,
  policyNumber,
  PUBLIC_URL,
  readPolicy,
  setPolicy,
} from "../../identity/policy.js";
import {
  boundedCount,
  flag,
  MethodError,
  optionalText,
  paramsObject,
  requiredText,
  type MethodContext,
  type TeamMethod,
} from "../methods.js";
import {
  TEAM_METHODS,
  TOPIC_ADMIN_KEYS,
  TOPIC_ADMIN_SETTINGS,
  TOPIC_ADMIN_USERS,
  type TeamAdminKey,
  type TeamAdminKeysEvent,
  type TeamAdminMintedToken,
  type TeamAdminSetting,
  type TeamAdminSettingsEvent,
  type TeamAdminUsersEvent,
} from "../protocol.js";
import { mintingConfig, type TeamService } from "../service.js";
import { serverStatus } from "../status.js";

/**
 * The most a cursor may be.
 *
 * Longer than any this server hands back, which is a number and an id. It is
 * here so that a cursor cannot become somewhere to put a payload, not because a
 * long one would be wrong: an unreadable cursor is answered with the first page.
 */
const CURSOR_LIMIT = 128;

/** How many accounts one page holds when the caller did not say. */
const DEFAULT_USER_PAGE = 50;

/**
 * The most accounts one page may hold.
 *
 * A page is a bounded amount of work rather than however much was asked for,
 * and each account here costs a second query for the groups it is in. Somebody
 * wanting the whole of a large team pages through it, which is what the cursor
 * is for.
 */
const MAXIMUM_USER_PAGE = 200;

/** How many decisions one page holds when the caller did not say. */
const DEFAULT_AUDIT_PAGE = 50;

/**
 * The most decisions one page may hold.
 *
 * The table is bounded at a couple of thousand rows, so this is not about
 * protecting the database; it is about the size of one answer on the wire, and
 * about a caller that asked for everything getting a page it can draw rather
 * than a frame it has to wait for.
 */
const MAXIMUM_AUDIT_PAGE = 200;

/** The most a client id may be. Long enough for a UUID and a word, short of a payload. */
const CLIENT_ID_LIMIT = 128;

/** The most a username may be. The name pattern caps it tighter; this is the gross bound. */
const USERNAME_LIMIT = 64;

/**
 * The most a `kid` may be.
 *
 * Every one this server writes is a base64url SHA-256 thumbprint, which is
 * forty-three characters. The bound is here so that the field cannot become
 * somewhere to put a payload, not because a longer one would be wrong: a `kid`
 * naming no key this server holds is answered as `not-found` whatever its shape.
 */
const KID_LIMIT = 128;

/**
 * The most a password may be.
 *
 * Generous, because a passphrase is longer than a password and length is the
 * whole of what makes either hard to guess. Bounded at all because it arrives
 * in a frame and is about to be hashed, and hashing is the most expensive thing
 * this server does while answering a call.
 */
const PASSWORD_LIMIT = 1024;


/** The most a setting's label may be. They are short words; this is the gross bound. */
const SETTING_LABEL_LIMIT = 64;

/** The most a setting's value may be. A name is capped tighter where it is stored. */
const SETTING_VALUE_LIMIT = 256;

/**
 * Refuse anybody who is not an operator.
 *
 * Read off the record the session identified for this call, so an account that
 * was taken out of the admin group a moment ago is refused on its very next
 * call rather than when its token expires. `refused` rather than `not-found`:
 * pretending a method is not there would send whoever is fixing a client in the
 * wrong direction, and there is nothing secret about the existence of a
 * management surface that the capability list does not already say.
 */
function requireOperator(context: MethodContext): void {
  if (!isOperator(context.user.groups)) {
    throw new MethodError("refused", "administering this server is for its operators");
  }
}

/**
 * One method of this family, with the gate in front of it.
 *
 * A wrapper rather than a line at the top of each handler, because the gate is
 * the thing that must not be forgotten and a line one can forget to write is a
 * line somebody eventually will. Written once here, every method below has it.
 */
function administered(
  name: string,
  handle: (params: unknown, context: MethodContext) => Promise<unknown> | unknown,
): TeamMethod {
  return {
    name,
    capability: "admin",
    handle: (params, context) => {
      requireOperator(context);
      return handle(params, context);
    },
  };
}

/** What a write knows about having been asked for before. */
interface Repeatable {
  /**
   * How this write is keyed, absent when the caller named no client id.
   *
   * Handed to the handler rather than kept private because one write notes
   * itself early: see `admin.tokens.mint`, whose answer cannot be worked out a
   * second time and so has to be written down as it is given.
   */
  readonly key: WriteKey | undefined;
  /** The write this call repeats, where it has happened before. */
  readonly already: RecordedWrite | undefined;
}

/**
 * One write of this family: gated, and done at most once per client id.
 *
 * The note of a write is taken here, after the handler has answered, so that
 * every method below is repeatable without each of them having to remember to
 * say so. A handler that noted itself already finds this a no-op — the note
 * keeps whatever the first of two identical calls wrote.
 *
 * The note is taken after the effect rather than before it. A process that died
 * between the two would let a replay act a second time, which is the same window
 * a crash between the effect and the answer already opens; claiming the key
 * first would trade that for a write nothing did and nobody can retry.
 *
 * **The effect and the note stay two commits.** Joining them looks obvious and
 * is not available here, for three reasons that each rule it out on their own.
 * The handler may `await` — creating an account hashes a password, rotating a
 * key writes a file — and a transaction held open across an await is one that
 * unrelated writes on this process's single connection would fall inside. The
 * handler already opens a transaction of its own where its effect is more than
 * one row, and `inTransaction` in src/identity/database.ts refuses to nest
 * rather than let SQLite throw the outer one away. And the handler announces
 * what it did before returning, which has to happen after the effect is
 * committed rather than while it is still provisional.
 *
 * What the second commit costs is the write barrier, which is what a write costs
 * anyway; the half-write it leaves open is the window the paragraph above
 * describes, and every method below is written to survive it — a repeat re-reads
 * the record rather than replaying an answer, and the two whose effect is not a
 * row at all are exactly the two no transaction could have covered.
 */
function administeredWrite(
  name: string,
  handle: (
    read: Record<string, unknown>,
    context: MethodContext,
    repeat: Repeatable,
  ) => Promise<unknown> | unknown,
): TeamMethod {
  return administered(name, async (params: unknown, context: MethodContext) => {
    const read = paramsObject(params);
    const clientId = optionalText(read, "clientId", CLIENT_ID_LIMIT);
    const key =
      clientId === undefined ? undefined : { account: context.user.id, method: name, clientId };
    const already = key === undefined ? undefined : findWrite(context.options.database, key);
    const value = await handle(read, context, { key, already });
    if (key !== undefined) {
      recordWrite(context.options.database, key);
    }
    return value;
  });
}

/** The settings surface, read from what this service was brought up with. */
function settingsOf(options: TeamService): TeamAdminSetting[] {
  return settingRows({
    root: options.root,
    database: options.database,
    config: options.config,
    fingerprint: options.fingerprint,
  });
}

/** One row of that surface, by the label it is both found and written by. */
function settingOf(options: TeamService, label: string): TeamAdminSetting | undefined {
  return settingsOf(options).find((row) => row.label === label);
}

/**
 * The most keys one answer carries.
 *
 * This list was settled as a whole answer along with the settings, on the
 * reasoning that its length is not a question anybody asks. That reasoning
 * holds for the settings, whose rows are a literal in this server — there is
 * nothing for a cursor to be a cursor over, and the list is the same length on
 * every deployment there will ever be. **It does not hold here.** A key is a
 * file, a rotation writes one, a retired key is kept rather than deleted, and
 * nothing takes one away. So this list is however many times an operator has
 * rotated over the life of a deployment, and the file names cap the serial at
 * four digits — which is a fact about a naming convention, not a bound anybody
 * chose.
 *
 * **Bounded and not paged, for the reason the project list is.** A cursor is
 * only a bound if every client honours it, and both surfaces that read this one
 * — the panel and `nlteam key list` — read it whole today. A rotation answers
 * with this same list and announces it on a topic, and neither of those is a
 * place a cursor can go at all, so paging would leave the same unbounded answer
 * arriving by two other routes. A ceiling with `total` beside it holds all
 * three.
 *
 * A thousand, the figure the project and member lists use, and it is generous
 * against every cadence worth naming: a server that rotates weekly reaches it
 * after nineteen years, and one that rotates daily after nearly three. What is
 * kept is the newest thousand — the list is newest serial first — so the key
 * that signs and every key still verifying a token are on it whatever was cut.
 */
const MAXIMUM_KEYS = 1000;

/**
 * The keys this server holds, as both the list and a rotation answer with them.
 *
 * One builder, for the reason there is one builder for an account: the rows a
 * change hands back and the rows a list carries must not come to differ by a
 * field.
 *
 * Takes what it reads rather than the store it reads from, so that where this
 * list stops can be checked without a thousand key pairs having to be generated
 * to check it.
 */
export function keyAnswer(
  all: readonly { readonly kid: string; readonly serial: number; readonly retired: boolean }[],
  signingKid: string | undefined,
): { keys: TeamAdminKey[]; total: number } {
  return {
    keys: all.slice(0, MAXIMUM_KEYS).map((key) => ({
      kid: key.kid,
      serial: key.serial,
      retired: key.retired,
      signing: key.kid === signingKid,
    })),
    // What this server holds, whatever the ceiling above left out. A list
    // shorter than this was cut, and saying so is the whole of what a client is
    // owed in place of a cursor it would have had to learn.
    total: all.length,
  };
}

/** The same answer, read off the store this server signs with. */
function keyRows(keys: KeyStore): { keys: TeamAdminKey[]; total: number } {
  return keyAnswer(keys.all, keys.published[0]?.kid);
}

/** The account a call names, or a refusal saying this server has no such name. */
function namedAccount(context: MethodContext, read: Record<string, unknown>): UserRecord {
  const username = requiredText(read, "username", USERNAME_LIMIT);
  const user = findUser(context.options.database, username);
  // A deleted account is a name kept for history, not one anything here can change.
  if (user === undefined || user.deletedAt !== undefined) {
    throw new MethodError("not-found", "there is no account of that name on this server");
  }
  return user;
}

/**
 * A password, read without being tidied up.
 *
 * Every other string on this wire is trimmed, because a name with a space on
 * the end is a name somebody typed carelessly. A password is not: the spaces
 * are part of the credential, and trimming one would store something other than
 * what the person was told to type — quietly, and only for some of them.
 */
function password(read: Record<string, unknown>, name: string): string {
  const value = read[name];
  if (typeof value !== "string" || value === "") {
    throw new MethodError("bad-params", `${name} has to be a non-empty string`);
  }
  if (Buffer.byteLength(value, "utf-8") > PASSWORD_LIMIT) {
    throw new MethodError("bad-params", `${name} is longer than this server hashes`);
  }
  return value;
}

/**
 * Refuse a change that would leave this server with no operator who can reach it.
 *
 * A management surface that lets a person lock themselves out with one click is
 * a trap, and this is the click: taking the last operator's administration away,
 * or disabling the last operator's account, leaves a server nobody can
 * administer over this protocol and nobody who can put that right over it
 * either.
 *
 * It is refused here and **not** on the command line, and that difference is the
 * whole of the design. `nlteam` runs on the machine that holds the storage root:
 * it is the rescue plane, it is how a server in this state is repaired, and a
 * rescue plane that would not do what nothing else can do would be no rescue at
 * all. Neither `user revoke-admin --root` nor `user disable --root` refuses
 * anything — both do as they are told, because the rule this function enforces
 * is the management plane's and whoever holds the disk is not inside it. So the
 * refusal names the command, because a person reading it in a panel is exactly
 * the person who needs to know there is a way back.
 */
function refuseIfLastOperator(context: MethodContext, user: UserRecord, rescue: string): void {
  if (!isOperator(user.groups)) {
    return;
  }
  if (countEnabledAdmins(context.options.database) > 1) {
    return;
  }
  throw new MethodError(
    "refused",
    `${user.username} is the only operator this server has who can sign in, and a server ` +
      "with none has nobody who can make one over this protocol. Make somebody else an " +
      `operator first, or run \`${rescue}\` on the machine this server runs on, against the ` +
      "storage root it was started with.",
  );
}

/** Say that an account changed, to whoever is watching the accounts. */
function announceUser(context: MethodContext, event: TeamAdminUsersEvent): void {
  context.publish(TOPIC_ADMIN_USERS, event);
}

/**
 * What a repeated mint already produced, where this server can still say.
 *
 * The note is the only record a mint leaves — nothing else keeps one, on
 * purpose — so a note that cannot be read is a mint this server can say nothing
 * true about. Undefined then, and the caller mints afresh, because an invented
 * expiry would be worse than a second token.
 */
function mintedBefore(note: RecordedWrite): TeamAdminMintedToken | undefined {
  if (note.answer === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(note.answer);
  } catch {
    return undefined;
  }
  const kept = parsed as { username?: unknown; expiresAt?: unknown };
  if (typeof kept.username !== "string" || typeof kept.expiresAt !== "number") {
    return undefined;
  }
  // No `token`. It was shown once and this server kept nothing; the protocol
  // says what a caller that lost one does about it.
  return { username: kept.username, expiresAt: kept.expiresAt };
}

/** One backup at a time per process: two would race for the same moment's name. */
let backupRunning = false;

function scheduled(database: DatabaseSync): { lastScheduled?: ScheduledBackup } {
  const last = lastScheduledBackup(database);
  return last === undefined ? {} : { lastScheduled: last };
}

const POLICY_ID_LIMIT = 64;

/** Run a policy change, turning a refusal of the policy itself into a refusal of the call. */
function policied<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof PolicyRefusal) throw new MethodError("bad-params", error.message);
    throw error;
  }
}

export function adminMethods(): TeamMethod[] {
  return [
    administered(TEAM_METHODS.adminUsersList, (params: unknown, context: MethodContext) => {
      const read = paramsObject(params);
      const cursor = optionalText(read, "cursor", CURSOR_LIMIT);
      const page = pageUsers(context.options.database, {
        limit: boundedCount(read, "limit", DEFAULT_USER_PAGE, MAXIMUM_USER_PAGE),
        ...(cursor === undefined ? {} : { before: cursor }),
      });
      return {
        // Composed by the builder every answer carrying an account uses, so
        // that the record a change hands back and the record a list carries
        // cannot come to differ by a field.
        users: (() => {
          const labels = policyLabels(context.options.database);
          return page.users.map((user) => {
            const policy = labels.get(user.id);
            return policy === undefined ? adminUserBody(user) : { ...adminUserBody(user), policy };
          });
        })(),
        // Opaque to the caller: `<createdAt>:<id>` as this server wrote it,
        // passed straight back. Absent when no page follows this one.
        ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      };
    }),
    administeredWrite(TEAM_METHODS.adminUsersCreate, async (read, context, repeat) => {
      const username = requiredText(read, "username", USERNAME_LIMIT);
      const secret = password(read, "password");
      // The figure comes from the store that enforces it rather than being
      // written twice. This reader refuses first and in the wording every
      // over-long field on this wire is refused with; the store is what holds
      // the two `--root` commands, which reach it with no reader in front.
      // Both read at the figure the store keeps and refused in the store's own
      // words, because these two are bounded for a reason worth telling
      // somebody: a claim too long for a header locks the account out of its own
      // server. The same input over --root is refused by the store itself, and
      // the two roads have to say one thing.
      const displayName = optionalText(read, "displayName", DISPLAY_NAME_LIMIT, DISPLAY_NAME_REFUSAL);
      const email = optionalText(read, "email", EMAIL_LIMIT, EMAIL_REFUSAL);
      // Which group it joins, as one flag rather than a list of names. Being in
      // the admin group is the whole of what a role decides on this server, and
      // a client naming groups freely would be inventing a vocabulary nothing
      // here has an opinion about.
      const operator = flag(read, "operator", false);

      if (repeat.already !== undefined) {
        const made = findUser(context.options.database, username);
        if (made !== undefined) {
          // The create already happened; this is the account it made, as it
          // stands now rather than as it was. Nothing changed, so — like every
          // idempotent write here — nothing is announced.
          return { user: adminUserBody(made) };
        }
      }

      let user: UserRecord;
      try {
        // The same call `nlteam user create` makes, with the same hasher, so
        // that what a username may be, how short a password may be and what
        // happens to a name already taken are answered once for both.
        user = await createUser(context.options.database, defaultPasswordHasher(), {
          username,
          password: secret,
          ...(displayName === undefined ? {} : { displayName }),
          ...(email === undefined ? {} : { email }),
          groups: [operator ? ADMIN_ROLE : DEFAULT_ROLE],
        });
      } catch (error) {
        if (error instanceof UsernameTakenError) {
          throw new MethodError("conflict", error.message);
        }
        if (
          error instanceof InvalidUsernameError ||
          error instanceof WeakPasswordError ||
          error instanceof InvalidDisplayNameError ||
          error instanceof InvalidEmailError ||
          error instanceof InvalidRoleError
        ) {
          // Carried through as they were written rather than reworded. These
          // sentences say what a name or a password may be, which is what
          // somebody retyping one needs, and a second wording here would be a
          // second set of rules to keep in step with the first.
          throw new MethodError("bad-params", error.message);
        }
        throw error;
      }

      const body = adminUserBody(user);
      announceUser(context, { kind: "user-created", user: body });
      return { user: body };
    }),
    administeredWrite(TEAM_METHODS.adminUsersDisable, (read, context, repeat) => {
      const user = namedAccount(context, read);
      if (repeat.already !== undefined || user.disabledAt !== undefined) {
        // Already disabled is the state the caller asked for. Answered rather
        // than done again, and doing it again would not be free: disabling
        // bumps the token epoch, so a second one would refuse whatever had been
        // minted in between.
        return { user: adminUserBody(user) };
      }
      refuseIfLastOperator(context, user, `nlteam user enable ${user.username}`);
      const body = adminUserBody(disableUser(context.options.database, user.username));
      announceUser(context, { kind: "user-disabled", user: body });
      context.recheck?.(user.id);
      return { user: body };
    }),
    administeredWrite(TEAM_METHODS.adminUsersEnable, (read, context, repeat) => {
      const user = namedAccount(context, read);
      if (repeat.already !== undefined || user.disabledAt === undefined) {
        return { user: adminUserBody(user) };
      }
      const body = adminUserBody(enableUser(context.options.database, user.username));
      announceUser(context, { kind: "user-enabled", user: body });
      return { user: body };
    }),
    administeredWrite(TEAM_METHODS.adminUsersGrantAdmin, (read, context, repeat) => {
      const user = namedAccount(context, read);
      if (repeat.already !== undefined || isOperator(user.groups)) {
        return { user: adminUserBody(user) };
      }
      const body = adminUserBody(setAdmin(context.options.database, user.username, true));
      announceUser(context, { kind: "user-granted-admin", user: body });
      return { user: body };
    }),
    administeredWrite(TEAM_METHODS.adminUsersRevokeAdmin, (read, context, repeat) => {
      const user = namedAccount(context, read);
      if (repeat.already !== undefined || !isOperator(user.groups)) {
        return { user: adminUserBody(user) };
      }
      refuseIfLastOperator(context, user, `nlteam user grant-admin ${user.username}`);
      const body = adminUserBody(setAdmin(context.options.database, user.username, false));
      announceUser(context, { kind: "user-revoked-admin", user: body });
      context.recheck?.(user.id);
      return { user: body };
    }),
    administeredWrite(TEAM_METHODS.adminUsersSetCreator, (read, context, repeat) => {
      const user = namedAccount(context, read);
      const creator = read["creator"];
      if (typeof creator !== "boolean") {
        throw new MethodError("bad-params", "creator has to be true or false");
      }
      if (repeat.already !== undefined || user.groups.includes(PROJECT_CREATOR_ROLE) === creator) {
        return { user: adminUserBody(user) };
      }
      const body = adminUserBody(setProjectCreator(context.options.database, user.username, creator));
      announceUser(context, { kind: "user-creator-set", user: body });
      return { user: body };
    }),
    administeredWrite(TEAM_METHODS.adminUsersRevokeTokens, (read, context, repeat) => {
      const user = namedAccount(context, read);
      if (repeat.already !== undefined) {
        return { user: adminUserBody(user) };
      }
      // The one write here that is never a no-op: the epoch moves every time it
      // is called, and calling it twice refuses whatever was minted in between.
      // That is why it is worth a client id though nothing about it looks like
      // a collision.
      const body = adminUserBody(revokeUserTokens(context.options.database, user.username));
      announceUser(context, { kind: "user-tokens-revoked", user: body });
      context.recheck?.(user.id);
      return { user: body };
    }),
    administeredWrite(TEAM_METHODS.adminTokensMint, (read, context, repeat) => {
      const user = namedAccount(context, read);
      if (repeat.already !== undefined) {
        const before = mintedBefore(repeat.already);
        if (before !== undefined) {
          return { minted: before };
        }
      }

      let minted;
      try {
        // What `nlteam token mint` mints, minus the password: whoever asked for
        // this has already proved who they are, and somebody who can disable
        // the account can hardly be stopped from issuing it a token.
        //
        // Signed with the store this server holds rather than one opened again
        // from the keys directory, so a token minted here is signed by the key
        // this server is actually publishing. The lifetimes are read as it is
        // minted, so one shortened a moment ago applies to it.
        minted = mintToken(user, context.options.keys.signingKey, mintingConfig(context.options), {
          purpose: "sign-in",
          // The claim that lets the machine this is pasted into decide whether
          // to trust this server, on a token that is about to leave the
          // building.
          ...(context.options.fingerprint === undefined
            ? {}
            : { authorityFingerprint: context.options.fingerprint }),
        });
      } catch (error) {
        if (error instanceof DisabledAccountError) {
          throw new MethodError("refused", error.message);
        }
        throw error;
      }

      // Milliseconds, as every other moment on this wire is; a token's own
      // `exp` is seconds, because that is what a JWT says.
      const answer = { username: user.username, expiresAt: minted.claims.exp * 1000 };
      if (repeat.key !== undefined) {
        // Noted here rather than left to the wrapper, because this is the one
        // answer that cannot be worked out again: nothing keeps a minted token,
        // so a repeat is told which account and until when, and nothing else.
        // What goes in the note is what is safe to keep, which is not the token.
        recordWrite(context.options.database, repeat.key, { answer: JSON.stringify(answer) });
      }
      // Nothing is published. A mint changes no record anybody is watching, and
      // the one thing it produced is a credential that must reach exactly one
      // pair of eyes — which is also why it is beside the rest of the answer
      // and not inside a sentence something might log.
      return { minted: { ...answer, token: minted.token } };
    }),
    administered(TEAM_METHODS.adminSettingsList, (_params: unknown, context: MethodContext) => ({
      // Whole rather than paged, and that is a decision rather than a gap. The
      // rows are a literal in settingRows: twelve of them today, and however many
      // that function is written to build tomorrow. There is no query behind
      // this that could return more of them, so a cursor would be a cursor over
      // a list whose length is a line of source, and a caller would page
      // through it once for nothing every time it drew the surface. If that
      // function ever came to build a row per something a server can have many
      // of, this is the sentence that would have to change.
      settings: settingsOf(context.options),
    })),
    administeredWrite(TEAM_METHODS.adminSettingsSet, (read, context, repeat) => {
      // Found by its label, which the settings list says is the key as well as
      // the caption. By label rather than by position, because a position only
      // means anything against the list a caller happened to read, and a row
      // added above another would silently move somebody's edit onto a
      // different setting.
      const label = requiredText(read, "label", SETTING_LABEL_LIMIT);
      const before = settingOf(context.options, label);
      if (before === undefined) {
        throw new MethodError("not-found", `this server has no setting called ${label}`);
      }
      const policy = policyNamed(before.label);
      if (policy !== undefined) {
        if (repeat.already !== undefined) return { setting: before };
        try {
          const raw = read["value"];
          if (typeof raw !== "string" || Buffer.byteLength(raw, "utf-8") > SETTING_VALUE_LIMIT) throw new MethodError("bad-params", "value has to be a string");
          setPolicy(context.options.database, policy.key, raw);
        } catch (error) {
          if (error instanceof InvalidPolicyError) throw new MethodError("bad-params", error.message);
          throw error;
        }
        const changed = settingOf(context.options, label) as TeamAdminSetting;
        if (changed.value !== before.value) context.publish(TOPIC_ADMIN_SETTINGS, { kind: "setting-changed", setting: changed } satisfies TeamAdminSettingsEvent);
        return { setting: changed };
      }
      const key = settingKeyOf(before.label);
      if (!before.editable || key === undefined) {
        // Refused rather than accepted and dropped. The identity settings and
        // the ports are named on the command line that started this server, so
        // a value written here would be thrown away — and something that looks
        // like it worked is worse than something that says it cannot.
        throw new MethodError(
          "refused",
          `${label} is read only: it is named on the command line this server was started ` +
            "with, so a value written here would be thrown away",
        );
      }
      if (repeat.already !== undefined) {
        return { setting: before };
      }

      const value = requiredText(read, "value", SETTING_VALUE_LIMIT);
      try {
        if (key === SERVER_NAME_KEY) {
          // Not every setting is a duration. A name is stored as it was typed,
          // and reading it as one would refuse every name that is not a number.
          setServerName(context.options.database, value);
        } else if (key === PUBLISH_LINEAGE_KEY) {
          // Nor is every setting free text. This one is a word out of a closed
          // set, and the set is checked where it is stored rather than here, so
          // that "is that a rule" has one answer wherever the question arrives
          // from.
          setPublishLineage(context.options.database, value);
        } else if (key === PROJECT_CREATE_KEY) {
          setProjectCreators(context.options.database, value);
        } else if (key === PROJECT_DELETE_KEY) {
          setProjectDeleters(context.options.database, value);
        } else if (key === PROJECT_ACCESS_KEY) {
          setProjectAccess(context.options.database, value);
        } else if (key === DOCUMENT_RETENTION_KEY) {
          setRetentionDays(context.options.database, value);
        } else if (key === COLLABORATION_KEY) {
          // A word out of a closed set as well, checked where it is stored for
          // the same reason. This is the one row on this surface whose value
          // decides what the rest of this protocol answers: the settings family
          // goes on working whichever way it is written, which is what makes a
          // deployment that has just been closed one an operator can open again.
          setCollaboration(context.options.database, value);
        } else if (isLifetimeKey(key)) {
          // The words this server wrote, taken back: a lifetime is shown as
          // "30 days" and a caller sending that back means it. `7d` and bare
          // seconds are taken too, the second being what a panel holding the
          // `seconds` a row carries beside its words would send.
          const seconds = readDuration(value);
          if (typeof seconds === "string") {
            throw new MethodError("bad-params", seconds);
          }
          setTokenLifetime(context.options.database, key, seconds);
        } else {
          // Asked rather than assumed, and refused rather than guessed at. A
          // setting added to this server without a branch here would otherwise
          // be read as a duration and refuse every value that is not a number,
          // which reads to a caller as its value being wrong rather than as
          // this server not knowing what to do with the row it just offered.
          throw new MethodError(
            "internal",
            `this server offers the ${label} setting but does not know how to write it`,
          );
        }
      } catch (error) {
        if (error instanceof MethodError) {
          throw error;
        }
        if (
          error instanceof InvalidServerNameError ||
          error instanceof InvalidSettingError ||
          error instanceof InvalidPublishLineageError ||
          error instanceof InvalidCollaborationModeError ||
          error instanceof InvalidProjectCreatorsError ||
          error instanceof InvalidProjectDeletersError ||
          error instanceof InvalidProjectAccessError ||
          error instanceof InvalidDocumentRetentionError
        ) {
          // Every way a value can be the wrong value, answered as the caller's
          // rather than as this server's. One of these missing would reach the
          // client as `internal` with its sentence stripped off — a value that
          // was refused, over a wire that says nothing about why.
          throw new MethodError("bad-params", error.message);
        }
        throw error;
      }

      const after = settingOf(context.options, label);
      if (after === undefined) {
        // The row was there a moment ago and is the one just written. Nothing
        // can take a row off this surface, so this is unreachable rather than a
        // case worth designing for; it is here because the alternative is
        // asserting away a lookup that really can answer with nothing.
        throw new MethodError("internal", `the ${label} setting could not be read back`);
      }
      if (after.value !== before.value) {
        const event: TeamAdminSettingsEvent = { kind: "setting-changed", setting: after };
        context.publish(TOPIC_ADMIN_SETTINGS, event);
      }
      return { setting: after };
    }),
    administered(TEAM_METHODS.adminKeysList, async (_params: unknown, context: MethodContext) => {
      // Read out of the store this server already holds rather than by opening
      // the keys directory again: the store is what mints and verifies with
      // these keys, and a second reader of the same files could answer with a
      // set this server is not actually using.
      //
      // Re-read first, so that a `nlteam key rotate` run in another terminal is
      // on this list without the server being restarted. The store throttles
      // its own re-reads, so asking on every call is a scan every few seconds
      // at worst.
      await context.options.keys.reload();
      // Bounded rather than paged, and `total` is how many this server holds:
      // see MAXIMUM_KEYS for why this list stopped being answered whole.
      return keyRows(context.options.keys);
    }),
    administeredWrite(TEAM_METHODS.adminKeysRotate, async (_read, context, repeat) => {
      const keys = context.options.keys;
      // Re-read before anything else, because a key file this process has not
      // seen — one a `nlteam key rotate` in another terminal wrote — would make
      // the next serial a name that is already taken, and the rotation would
      // then fail on a file that exists rather than on anything an operator did.
      await keys.reload();
      if (repeat.already !== undefined) {
        return keyRows(keys);
      }
      // Safe at any moment, which is why nothing here asks for confirmation:
      // the new key signs from now on, every key that is not retired goes on
      // being published, and a token signed a second ago still verifies.
      await keys.rotate();
      const rotated = keyRows(keys);
      // The event carries the ceiling and the count the answer does. A topic is
      // not somewhere a cursor can go, so an announcement that carried the
      // whole list would be the unbounded answer arriving by another route.
      const event: TeamAdminKeysEvent = {
        kind: "keys-rotated",
        keys: rotated.keys,
        total: rotated.total,
      };
      context.publish(TOPIC_ADMIN_KEYS, event);
      return rotated;
    }),
    administeredWrite(TEAM_METHODS.adminKeysRetire, async (read, context, repeat) => {
      const kid = requiredText(read, "kid", KID_LIMIT);
      const keys = context.options.keys;
      // Re-read for the reason a rotation does and for a sharper one: what this
      // answers with is a statement about which keys are published, and a file
      // renamed under `<root>/keys/` while this server was running is a key it
      // would otherwise both publish and report as published.
      await keys.reload();
      const key = keys.find(kid);
      if (key === undefined) {
        // Retired keys are found too — a `kid` this server has never held is
        // the only thing this refuses, and it is not the caller's fault that a
        // panel may be holding a list from before a directory was tidied.
        throw new MethodError("not-found", `no key with kid ${kid} is on this server`);
      }
      if (repeat.already !== undefined || key.retired) {
        // The note is keyed by the client id and not by the key named, which is
        // the point of it here: a call retried after a dropped socket retires
        // the key the first of the two named, and a client that reused one id
        // for a second key retires nothing rather than a key nobody asked twice
        // about. A key already retired is the state that was asked for, so it
        // is answered and not announced a second time.
        return keyRows(keys);
      }
      try {
        // Ends the key's life: it stops being published, so every token it
        // signed is refused from this moment by this server and by anything
        // else holding the JWKS. That is the point of the verb, and it is why
        // nothing here asks whether the operator meant it — a key believed to
        // be compromised is retired at the cost of everybody signing in again,
        // and that cost is what was being bought.
        await keys.retire(kid);
      } catch (error) {
        if (error instanceof SigningKeyRetirementError) {
          // The one retirement this server will not make, and it is refused for
          // the caller's sake rather than the server's: it would refuse the very
          // token the call arrived on and leave nothing able to sign another.
          throw new MethodError("refused", error.message);
        }
        throw error;
      }
      const after = keyRows(keys);
      // The same list, on the same topic and with the same `total`, as a
      // rotation announces. A panel replaces what it holds either way.
      const event: TeamAdminKeysEvent = {
        kind: "key-retired",
        keys: after.keys,
        total: after.total,
      };
      context.publish(TOPIC_ADMIN_KEYS, event);
      return after;
    }),
    administered(TEAM_METHODS.adminAuditList, (params: unknown, context: MethodContext) => {
      const read = paramsObject(params);
      const cursor = optionalText(read, "cursor", CURSOR_LIMIT);
      const username = optionalText(read, "username", USERNAME_LIMIT);
      const action = optionalText(read, "action", 120);
      const outcome = optionalText(read, "outcome", 16);
      if (outcome !== undefined && outcome !== "allowed" && outcome !== "refused") {
        throw new MethodError("bad-params", "outcome is allowed or refused");
      }
      const moment = (name: string): number | undefined => {
        const value = read[name];
        if (value === undefined || value === null) return undefined;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
          throw new MethodError("bad-params", `${name} is a time in milliseconds`);
        }
        return value;
      };
      const since = moment("since");
      const until = moment("until");
      const page = pageDecisions(context.options.database, {
        limit: boundedCount(read, "limit", DEFAULT_AUDIT_PAGE, MAXIMUM_AUDIT_PAGE),
        ...(cursor === undefined ? {} : { before: cursor }),
        ...(username === undefined ? {} : { username }),
        ...(action === undefined ? {} : { action }),
        ...(outcome === undefined ? {} : { allowed: outcome === "allowed" }),
        ...(since === undefined ? {} : { since }),
        ...(until === undefined ? {} : { until }),
      });
      return {
        // Newest first, because the order somebody looks for a refusal in is
        // backwards from now.
        decisions: page.decisions,
        ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
      };
    }),
    administered(TEAM_METHODS.adminUsersResetLink, (params: unknown, context: MethodContext) => {
      const database = context.options.database;
      const user = namedAccount(context, paramsObject(params));
      if (user.isServiceAccount || user.disabledAt !== undefined) {
        throw new MethodError("refused", "a disabled or service account cannot be given a reset link");
      }
      const made = createPasswordReset(database, user.id, context.user.id);
      const path = `/console/reset/${made.token}`;
      const base = readPolicy(database, PUBLIC_URL).replace(/\/+$/, "");
      recordDecision(database, {
        username: context.user.username,
        resource: `account:${user.username}`,
        allowed: true,
        detail: "password reset link made",
      });
      // The link is shown once, to the admin who asked; only its hash is kept.
      return { path, ...(base === "" ? {} : { url: `${base}${path}` }), expiresAt: made.expiresAt };
    }),
    administered(TEAM_METHODS.adminUsersResetTwoFactor, (params: unknown, context: MethodContext) => {
      const database = context.options.database;
      const user = namedAccount(context, paramsObject(params));
      removeTotp(database, user.id);
      recordDecision(database, {
        username: context.user.username,
        resource: `account:${user.username}`,
        allowed: true,
        detail: "two-step sign-in reset by an admin",
      });
      return { user: adminUserBody(user) };
    }),
    administeredWrite(TEAM_METHODS.adminUsersDelete, (read, context, repeat) => {
      const username = requiredText(read, "username", USERNAME_LIMIT);
      const found = findUser(context.options.database, username);
      if (found !== undefined && found.deletedAt !== undefined && repeat.already !== undefined) {
        return { deleted: { id: found.id, username: found.username } };
      }
      const user = namedAccount(context, read);
      if (user.id === context.user.id) {
        throw new MethodError("refused", "an operator cannot delete their own account; ask another operator");
      }
      refuseIfLastOperator(context, user, `nlteam user enable ${user.username}`);
      deleteUser(context.options.database, user.username);
      recordDecision(context.options.database, {
        username: context.user.username,
        resource: `account:${user.username}`,
        allowed: true,
        detail: "account deleted by an admin",
      });
      const deleted = { id: user.id, username: user.username };
      announceUser(context, { kind: "user-deleted", ...deleted });
      context.recheck?.(user.id);
      return { deleted };
    }),
    administeredWrite(TEAM_METHODS.adminUsersLock, (read, context, repeat) => {
      const user = namedAccount(context, read);
      const minutes = read["minutes"];
      if (minutes !== undefined && (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 525_600)) {
        throw new MethodError("bad-params", "minutes has to be a whole number from 1 to 525600, or left out for a lock with no end");
      }
      if (repeat.already !== undefined) {
        return { user: adminUserBody(user) };
      }
      if (user.id === context.user.id) {
        throw new MethodError("refused", "an operator cannot lock their own account");
      }
      const until = minutes === undefined ? undefined : Date.now() + minutes * 60_000;
      const body = adminUserBody(lockUser(context.options.database, user.username, until));
      announceUser(context, { kind: "user-locked", user: body });
      return { user: body };
    }),
    administeredWrite(TEAM_METHODS.adminUsersUnlock, (read, context, repeat) => {
      const user = namedAccount(context, read);
      if (repeat.already !== undefined || (!isLocked(user) && user.lockedUntil === undefined)) {
        return { user: adminUserBody(user) };
      }
      const body = adminUserBody(unlockUser(context.options.database, user.username));
      announceUser(context, { kind: "user-unlocked", user: body });
      return { user: body };
    }),
    administeredWrite(TEAM_METHODS.adminUsersUpdate, (read, context) => {
      const user = namedAccount(context, read);
      const displayName = optionalText(read, "displayName", DISPLAY_NAME_LIMIT, DISPLAY_NAME_REFUSAL);
      if (read["displayName"] !== undefined && displayName === undefined) {
        throw new MethodError("bad-params", "displayName has to be a non-empty string");
      }
      // An empty address takes the one the account had away.
      const email = read["email"] === undefined ? undefined : (optionalText(read, "email", EMAIL_LIMIT, EMAIL_REFUSAL) ?? "");
      if (email !== undefined && email !== "" && !/^[^\s@]+@[^\s@]+$/.test(email)) {
        throw new MethodError("bad-params", "that is not an email address");
      }
      let changed: UserRecord;
      try {
        changed = updateUserProfile(context.options.database, user.username, {
          ...(displayName === undefined ? {} : { displayName }),
          ...(email === undefined ? {} : { email }),
        });
      } catch (error) {
        if (error instanceof InvalidDisplayNameError || error instanceof InvalidEmailError) {
          throw new MethodError("bad-params", error.message);
        }
        throw error;
      }
      const body = adminUserBody(changed);
      announceUser(context, { kind: "user-updated", user: body });
      return { user: body };
    }),
    administered(TEAM_METHODS.adminPoliciesList, (_params: unknown, context: MethodContext) => ({
      templates: listPolicyTemplates(context.options.database),
    })),
    administered(TEAM_METHODS.adminPoliciesSave, (params: unknown, context: MethodContext) => {
      const read = paramsObject(params);
      const id = optionalText(read, "id", POLICY_ID_LIMIT);
      const description = optionalText(read, "description", POLICY_DESCRIPTION_LIMIT);
      const template = policied(() =>
        savePolicyTemplate(context.options.database, {
          ...(id === undefined ? {} : { id }),
          name: requiredText(read, "name", POLICY_NAME_LIMIT),
          ...(description === undefined ? {} : { description }),
          policy: parsePolicy(read["policy"]),
        }),
      );
      recordDecision(context.options.database, {
        username: context.user.username,
        resource: `policy:${template.name}`,
        allowed: true,
        detail: id === undefined ? "account policy template made" : `account policy template changed (${template.accounts} accounts follow it)`,
      });
      return { template };
    }),
    administered(TEAM_METHODS.adminPoliciesDelete, (params: unknown, context: MethodContext) => {
      const id = requiredText(paramsObject(params), "id", POLICY_ID_LIMIT);
      const template = findPolicyTemplate(context.options.database, id);
      if (template !== undefined && deletePolicyTemplate(context.options.database, id)) {
        recordDecision(context.options.database, {
          username: context.user.username,
          resource: `policy:${template.name}`,
          allowed: true,
          detail: "account policy template removed; its accounts keep its settings as their own",
        });
      }
      return {};
    }),
    administered(TEAM_METHODS.adminUsersPolicy, (params: unknown, context: MethodContext) => {
      const user = namedAccount(context, paramsObject(params));
      return accountPolicyView(context.options.database, user.id);
    }),
    administered(TEAM_METHODS.adminUsersPolicySet, (params: unknown, context: MethodContext) => {
      const read = paramsObject(params);
      const raw = read["usernames"] ?? (read["username"] === undefined ? undefined : [read["username"]]);
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAXIMUM_USER_PAGE || raw.some((name) => typeof name !== "string")) {
        throw new MethodError("bad-params", "name the account in username, or several in usernames");
      }
      const users = (raw as string[]).map((username) => namedAccount(context, { username }));
      const templateId = optionalText(read, "template", POLICY_ID_LIMIT);
      let assignment: PolicyAssignment;
      if (read["clear"] === true) {
        assignment = null;
      } else if (templateId !== undefined) {
        assignment = { template: templateId };
      } else if (read["policy"] !== undefined) {
        assignment = { policy: policied(() => parsePolicy(read["policy"])) };
      } else {
        throw new MethodError("bad-params", "give a template, a policy, or clear: true");
      }
      for (const user of users) {
        policied(() => setAccountPolicy(context.options.database, user.id, assignment, context.user.username));
        recordDecision(context.options.database, {
          username: context.user.username,
          resource: `account:${user.username}`,
          allowed: true,
          detail: assignment === null ? "account policy cleared" : "template" in assignment ? "account policy template applied" : "account policy set",
        });
      }
      return { policies: users.map((user) => ({ username: user.username, ...accountPolicyView(context.options.database, user.id) })) };
    }),
    administered(TEAM_METHODS.adminStorageList, (_params: unknown, context: MethodContext) => {
      const database = context.options.database;
      return {
        buildLimitBytes: buildLimitBytes(database),
        projects: listProjects(database).map((project) => ({
          ...storageView(database, project.id),
          name: project.name,
          ...(project.title === undefined ? {} : { title: project.title }),
          ...(project.archivedAt === undefined ? {} : { archivedAt: project.archivedAt }),
        })),
      };
    }),
    administered(TEAM_METHODS.adminBackupsList, async (_params: unknown, context: MethodContext) => ({
      backups: await listBackups(context.options.root),
      everyHours: policyNumber(context.options.database, BACKUP_EVERY_HOURS),
      keep: policyNumber(context.options.database, BACKUP_KEEP),
      ...scheduled(context.options.database),
    })),
    administered(TEAM_METHODS.adminBackupsCreate, async (_params: unknown, context: MethodContext) => {
      const database = context.options.database;
      const root = context.options.root;
      if (backupRunning) {
        throw new MethodError("conflict", "a backup is being taken already");
      }
      backupRunning = true;
      try {
        const made = await createBackup(root, database);
        await pruneBackups(root, policyNumber(database, BACKUP_KEEP));
        recordDecision(database, {
          username: context.user.username,
          resource: "server:backup",
          allowed: true,
          detail: `backup taken: ${made.name}`,
        });
        return { backup: made };
      } finally {
        backupRunning = false;
      }
    }),
    administered(TEAM_METHODS.adminDocumentsStatus, (_params: unknown, context: MethodContext) => {
      const database = context.options.database;
      const authorities = context.options.authorities;
      const loaded = new Map((authorities?.status() ?? []).map((entry) => [entry.projectId, entry]));
      // Every project with a log or a saved version, held in memory or not: one that went quiet
      // and was let go still has its log and its versions.
      const rows = database
        .prepare(
          `SELECT p.id AS id, p.name AS name,
                  (SELECT COUNT(*) FROM doc_effects e WHERE e.project_id = p.id) AS log_rows,
                  (SELECT MAX(seq) FROM doc_effects e WHERE e.project_id = p.id) AS log_seq,
                  s.seq AS snapshot_seq, s.at AS snapshot_at, s.pruned_through AS pruned_through,
                  (SELECT COUNT(*) FROM doc_versions v WHERE v.project_id = p.id) AS versions
             FROM projects p LEFT JOIN doc_snapshots s ON s.project_id = p.id
            ORDER BY p.name`,
        )
        .all() as Array<{
        id: string;
        name: string;
        log_rows: number;
        log_seq: number | null;
        snapshot_seq: number | null;
        snapshot_at: number | null;
        pruned_through: number | null;
        versions: number;
      }>;
      return {
        held: authorities !== undefined,
        retainDays: storedRetentionDays(database),
        projects: rows
          .filter((row) => loaded.has(row.id) || row.log_rows > 0 || row.snapshot_seq !== null)
          .map((row) => {
            const held = loaded.get(row.id);
            return {
              project: row.id,
              name: row.name,
              loaded: held !== undefined,
              seq: held?.seq ?? Math.max(row.log_seq ?? 0, row.snapshot_seq ?? 0),
              savedSeq: held?.snapshotSeq ?? row.snapshot_seq ?? 0,
              ...(row.snapshot_at === null ? {} : { savedAt: row.snapshot_at }),
              logRows: row.log_rows,
              prunedThrough: row.pruned_through ?? 0,
              versions: row.versions,
              ...(held === undefined ? {} : { lastEditAt: held.lastEditAt, owedFiles: held.owedFiles, unreadable: held.unreadable, documents: held.documents }),
            };
          }),
      };
    }),
    administered(TEAM_METHODS.adminServerStatus, (_params: unknown, context: MethodContext) =>
      // Worked out when somebody asks and kept for a stated moment, never on a
      // timer - see src/team/status.ts for what that costs and why it is worth
      // it. The answer carries when it was worked out, so a panel can say "as
      // of" instead of implying it is live.
      serverStatus(context.options),
    ),
    administered(TEAM_METHODS.adminBrandSet, (params: unknown, context: MethodContext) => {
      // The accent alone: a logo is bytes, and bytes go over HTTP
      // (PUT /api/console/v1/brand/logo), not in a frame.
      const read = paramsObject(params);
      const accent = read["accent"];
      if (accent !== undefined) {
        if (accent !== null && (typeof accent !== "string" || !isAccent(accent))) {
          throw new MethodError("bad-params", "accent has to be a colour written #rrggbb, or null");
        }
        setBrandAccent(context.options.database, accent as string | null);
      }
      const layout = read["signinLayout"];
      if (layout !== undefined) {
        if (typeof layout !== "string" || !isSigninLayout(layout)) {
          throw new MethodError("bad-params", "signinLayout is center, left or right");
        }
        setSigninLayout(context.options.database, layout);
      }
      const watermark = read["watermark"];
      if (watermark !== undefined) {
        if (typeof watermark !== "object" || watermark === null || Array.isArray(watermark)) {
          throw new MethodError("bad-params", "watermark is an object of enabled and text");
        }
        const change = watermark as Record<string, unknown>;
        if (change["enabled"] !== undefined && typeof change["enabled"] !== "boolean") {
          throw new MethodError("bad-params", "watermark.enabled is true or false");
        }
        if (change["text"] !== undefined && (typeof change["text"] !== "string" || [...change["text"]].length > WATERMARK_TEXT_LIMIT)) {
          throw new MethodError("bad-params", `watermark.text is at most ${WATERMARK_TEXT_LIMIT} characters`);
        }
        setWatermark(context.options.database, {
          ...(change["enabled"] === undefined ? {} : { enabled: change["enabled"] as boolean }),
          ...(change["text"] === undefined ? {} : { text: change["text"] as string }),
        });
      }
      return {
        brand: storedBrand(context.options.database),
        signin: storedSigninLook(context.options.database),
        watermark: storedWatermark(context.options.database),
      };
    }),
    administered(TEAM_METHODS.adminEmailTest, async (params: unknown, context: MethodContext) => {
      // One message through the relay the email.* policies name, to the operator by default, so a
      // wrong port or password shows up here and not as a digest nobody received.
      const read = paramsObject(params);
      const relay = smtpSettings(context.options.database);
      if (relay === undefined) throw new MethodError("unavailable", "set email.smtp_host and email.from first");
      const to = plainAddress(optionalText(read, "to", 254) ?? context.user.email ?? "");
      if (to === undefined) throw new MethodError("bad-params", "name an address to send to: this account has none");
      try {
        await sendMail(relay, {
          to,
          subject: "NarraLeaf Team：测试邮件 / test message",
          text: `这封邮件来自 NarraLeaf Team 服务器，说明邮件设置可以用。\nThis message comes from your NarraLeaf Team server: its mail settings work.\n\n— ${context.account.username}`,
        });
      } catch (error) {
        throw new MethodError("unavailable", error instanceof Error ? error.message : String(error));
      }
      return { to };
    }),
  ];
}
