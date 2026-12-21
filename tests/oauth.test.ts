/**
 * Studio signing in through the browser: this server as an OAuth authorization
 * server, end to end over HTTP and rule by rule underneath.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { identifyToken } from "../src/identity/bearer.js";
import { identityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import {
  approveAuthorization,
  checkAuthorizeRequest,
  decideDevice,
  isLoopbackRedirect,
  listGrants,
  pollDevice,
  redeemCode,
  refreshGrant,
  revokeGrant,
  startDevice,
  type AuthorizeRequest,
} from "../src/identity/oauth.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { REQUIRE_TWO_FACTOR, setPolicy } from "../src/identity/policy.js";
import { SignInLimiter } from "../src/identity/signin.js";
import { beginTotp, confirmTotp, SECOND_STEP_FIRST_MESSAGE, totpCode } from "../src/identity/totp.js";
import { mintToken } from "../src/identity/tokens.js";
import { createPasswordReset, usePasswordReset } from "../src/identity/resets.js";
import { createUser, disableUser, enableUser, requireUser, revokeUserTokens } from "../src/identity/users.js";
import { WEB_SESSION_COOKIE } from "../src/identity/websessions.js";
import type { TeamService } from "../src/team/service.js";
import { webHandler } from "../src/web/router.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-oauth-");
const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);
const PASSWORD = "a password nobody guesses";
const REDIRECT = "http://127.0.0.1:53682/callback";

const servers: Server[] = [];
const databases: DatabaseSync[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const db of databases.splice(0)) db.close();
});

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeQuery(challenge: string, extra: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    client_id: "narraleaf-studio",
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    device_name: "the studio iMac",
    ...extra,
  });
}

async function setup() {
  const root = await temporaryRoot();
  const layout = identityLayout(root);
  const database = await openMigratedDatabase(layout.databasePath);
  databases.push(database);
  const keys = await KeyStore.open(layout.keysDir);
  const config = identityConfig({});
  const service: TeamService = { database, keys, config, root, dataPort: 1, healthPort: 1, signIns: new SignInLimiter() };
  await createUser(database, hasher, { username: "ada", password: PASSWORD, displayName: "Ada" });
  return { database, keys, config, service, ada: () => requireUser(database, "ada") };
}

function approved(database: DatabaseSync, user: ReturnType<typeof requireUser>, challenge: string): string {
  const checked = checkAuthorizeRequest(authorizeQuery(challenge)) as AuthorizeRequest;
  return new URL(approveAuthorization(database, user, checked)).searchParams.get("code") ?? "";
}

describe("an authorization request", () => {
  it("accepts only Studio, a loopback redirect by IP, and a S256 challenge", () => {
    const { challenge } = pkce();
    expect("error" in checkAuthorizeRequest(authorizeQuery(challenge))).toBe(false);
    expect(checkAuthorizeRequest(authorizeQuery(challenge, { client_id: "other" }))).toMatchObject({
      error: "invalid_client",
    });
    expect(checkAuthorizeRequest(authorizeQuery(challenge, { code_challenge_method: "plain" }))).toMatchObject({
      error: "invalid_request",
    });
    for (const redirect of [
      "https://evil.example/cb",
      "http://localhost:4000/cb",
      "http://127.0.0.1/cb",
      "http://user@127.0.0.1:4000/cb",
    ]) {
      expect(isLoopbackRedirect(redirect)).toBe(false);
    }
    expect(isLoopbackRedirect("http://[::1]:4000/cb")).toBe(true);
  });
});

describe("redeeming a code", () => {
  it("issues a grant once, to the verifier that made the challenge", async () => {
    const { database, ada } = await setup();
    const { verifier, challenge } = pkce();
    const code = approved(database, ada(), challenge);

    const wrong = redeemCode(database, { code, clientId: "narraleaf-studio", redirectUri: REDIRECT, verifier: pkce().verifier });
    expect(wrong).toMatchObject({ error: "invalid_grant" });
    // The code went with the failed attempt: an intercepted code cannot be tried twice.
    expect(redeemCode(database, { code, clientId: "narraleaf-studio", redirectUri: REDIRECT, verifier })).toMatchObject({
      error: "invalid_grant",
    });

    const fresh = approved(database, ada(), challenge);
    const issued = redeemCode(database, { code: fresh, clientId: "narraleaf-studio", redirectUri: REDIRECT, verifier });
    expect("error" in issued).toBe(false);
    expect(listGrants(database, ada().id).map((grant) => grant.deviceName)).toEqual(["the studio iMac"]);
  });

  it("refuses a code redeemed for another redirect", async () => {
    const { database, ada } = await setup();
    const { verifier, challenge } = pkce();
    const code = approved(database, ada(), challenge);
    expect(
      redeemCode(database, { code, clientId: "narraleaf-studio", redirectUri: "http://127.0.0.1:1/x", verifier }),
    ).toMatchObject({ error: "invalid_grant" });
  });
});

describe("a grant", () => {
  async function granted() {
    const context = await setup();
    const { verifier, challenge } = pkce();
    const code = approved(context.database, context.ada(), challenge);
    const issued = redeemCode(context.database, { code, clientId: "narraleaf-studio", redirectUri: REDIRECT, verifier });
    if ("error" in issued) throw new Error(issued.description);
    return { ...context, issued };
  }

  it("rotates its refresh token, and revokes itself when an old one is replayed", async () => {
    const { database, issued } = await granted();
    const next = refreshGrant(database, { refreshToken: issued.refreshToken, clientId: "narraleaf-studio" });
    if ("error" in next) throw new Error(next.description);
    expect(next.grantId).toBe(issued.grantId);
    expect(next.refreshToken).not.toBe(issued.refreshToken);

    // The first one again: somebody else holds the chain.
    expect(refreshGrant(database, { refreshToken: issued.refreshToken, clientId: "narraleaf-studio" })).toMatchObject({
      error: "invalid_grant",
    });
    expect(refreshGrant(database, { refreshToken: next.refreshToken, clientId: "narraleaf-studio" })).toMatchObject({
      error: "invalid_grant",
    });
  });

  it("ends when the account's tokens are revoked", async () => {
    const { database, issued } = await granted();
    revokeUserTokens(database, "ada");
    expect(refreshGrant(database, { refreshToken: issued.refreshToken, clientId: "narraleaf-studio" })).toMatchObject({
      error: "invalid_grant",
    });
  });

  /** Refresh, and insist it worked. */
  function refreshed(database: DatabaseSync, refreshToken: string) {
    const next = refreshGrant(database, { refreshToken, clientId: "narraleaf-studio" });
    if ("error" in next) throw new Error(next.description);
    return next;
  }

  it("revokes itself when a refresh token of any age is replayed, not only the last one", async () => {
    const { database, keys, config, ada, issued } = await granted();
    // Somebody copied the first refresh token and has used the chain twice
    // since, so the device it was copied from is two generations behind.
    const second = refreshed(database, issued.refreshToken);
    const third = refreshed(database, second.refreshToken);
    const access = mintToken(ada(), keys.signingKey, config, { grant: issued.grantId }).token;
    expect(identifyToken(database, keys, config, access).kind).toBe("identified");

    // The device comes back with the token it has always had. That it was
    // spent is the evidence two parties hold the chain, however long ago.
    const replayed = refreshGrant(database, { refreshToken: issued.refreshToken, clientId: "narraleaf-studio" });
    expect(replayed).toMatchObject({ error: "invalid_grant" });
    expect("error" in replayed && replayed.description).toMatch(/already used/);

    // Both holders are out: the newest refresh token, and the access token.
    expect(refreshGrant(database, { refreshToken: third.refreshToken, clientId: "narraleaf-studio" })).toMatchObject({
      error: "invalid_grant",
    });
    expect(listGrants(database, ada().id)).toEqual([]);
    expect(identifyToken(database, keys, config, access)).toEqual({ kind: "refused", reason: "revoked-grant" });
  });

  it("remembers every refresh token a grant has spent, and forgets them with the grant", async () => {
    const { database, ada, issued } = await granted();
    const spent = (): number =>
      Number(database.prepare("SELECT COUNT(*) AS n FROM oauth_refresh_spent WHERE grant_id = ?").get(issued.grantId)?.["n"]);
    let current = issued.refreshToken;
    for (let turn = 0; turn < 5; turn += 1) {
      current = refreshed(database, current).refreshToken;
    }
    expect(spent()).toBe(5);
    // Only hashes, as everywhere else in this flow.
    const rows = database.prepare("SELECT refresh_hash FROM oauth_refresh_spent").all();
    expect(rows.map((row) => row["refresh_hash"])).not.toContain(issued.refreshToken);

    // A grant that is over refuses everything, so there is nothing left for
    // the list to detect and it is not kept.
    expect(revokeGrant(database, issued.grantId, ada().id)).toBe(true);
    expect(spent()).toBe(0);
  });

  it("forgets a grant's spent refresh tokens when the grant's row goes", async () => {
    const { database, issued } = await granted();
    refreshed(database, issued.refreshToken);
    database.prepare("DELETE FROM oauth_grants WHERE id = ?").run(issued.grantId);
    expect(database.prepare("SELECT COUNT(*) AS n FROM oauth_refresh_spent").get()?.["n"]).toBe(0);
  });

  it("forgets what a grant spent once it has expired unused, at the next sign-in", async () => {
    const { database, ada, issued } = await granted();
    refreshed(database, issued.refreshToken);
    // Unused for longer than a refresh token lasts: it can never be refreshed
    // again, so there is nothing left for its list to catch.
    database.prepare("UPDATE oauth_grants SET expires_at = ? WHERE id = ?").run(Date.now() - 1, issued.grantId);

    const { verifier, challenge } = pkce();
    const code = approved(database, ada(), challenge);
    const again = redeemCode(database, { code, clientId: "narraleaf-studio", redirectUri: REDIRECT, verifier });
    if ("error" in again) throw new Error(again.description);
    refreshed(database, again.refreshToken);

    const rows = database.prepare("SELECT grant_id FROM oauth_refresh_spent").all();
    expect(rows.map((row) => row["grant_id"])).toEqual([again.grantId]);
  });

  it("still catches the one replay a grant refreshed before this list existed can show", async () => {
    const { database, issued } = await granted();
    const second = refreshed(database, issued.refreshToken);
    // A database migrated with a grant in flight: the grant knows the token it
    // last replaced, and the list has nothing about it.
    database.prepare("DELETE FROM oauth_refresh_spent").run();

    const replayed = refreshGrant(database, { refreshToken: issued.refreshToken, clientId: "narraleaf-studio" });
    expect("error" in replayed && replayed.description).toMatch(/already used/);
    expect(refreshGrant(database, { refreshToken: second.refreshToken, clientId: "narraleaf-studio" })).toMatchObject({
      error: "invalid_grant",
    });
  });
});

describe("the device flow", () => {
  it("waits, slows a hasty poller, and issues once somebody approves the code", async () => {
    const { database, ada } = await setup();
    const started = startDevice(database, { clientId: "narraleaf-studio", deviceName: "build box" }, 0);
    if ("error" in started) throw new Error(started.description);
    expect(started.userCode).toMatch(/^[B-Z]{4}-[B-Z]{4}$/);

    const poll = (now: number) => pollDevice(database, { deviceCode: started.deviceCode, clientId: "narraleaf-studio" }, now);
    expect(poll(1000)).toMatchObject({ error: "authorization_pending" });
    expect(poll(2000)).toMatchObject({ error: "slow_down" });

    expect(decideDevice(database, started.userCode.toLowerCase().replace("-", " "), ada(), true, 3000)).toBe(true);
    const issued = poll(9000);
    expect("error" in issued).toBe(false);
    // Used up.
    expect(poll(20000)).toMatchObject({ error: "invalid_grant" });
  });

  it("tells a device it was refused", async () => {
    const { database, ada } = await setup();
    const started = startDevice(database, { clientId: "narraleaf-studio" }, 0);
    if ("error" in started) throw new Error(started.description);
    decideDevice(database, started.userCode, ada(), false, 1);
    expect(pollDevice(database, { deviceCode: started.deviceCode, clientId: "narraleaf-studio" }, 2)).toMatchObject({
      error: "access_denied",
    });
  });
});

describe("an approval nobody has redeemed yet", () => {
  /**
   * The three things done to an account somebody else got into. Each has to
   * end what that somebody approved from its console as well as what they hold.
   */
  const cutOff: Readonly<Record<string, (database: DatabaseSync) => Promise<void>>> = {
    "its tokens are revoked": async (database) => {
      revokeUserTokens(database, "ada");
    },
    "it is disabled, and enabled again": async (database) => {
      disableUser(database, "ada");
      enableUser(database, "ada");
    },
    "its password is set from a reset link": async (database) => {
      const link = createPasswordReset(database, requireUser(database, "ada").id, undefined);
      expect((await usePasswordReset(database, hasher, link.token, "a brand new long password")).kind).toBe("done");
    },
  };

  for (const [when, act] of Object.entries(cutOff)) {
    it(`is not redeemable as a code once ${when}`, async () => {
      const { database, ada } = await setup();
      const { verifier, challenge } = pkce();
      const code = approved(database, ada(), challenge);

      await act(database);

      // Approved a minute ago from a console session that has just been ended:
      // redeeming it now would make a grant at the new epoch, which the
      // revocation that was meant to end it could no longer reach.
      expect(redeemCode(database, { code, clientId: "narraleaf-studio", redirectUri: REDIRECT, verifier })).toMatchObject({
        error: "invalid_grant",
      });
      expect(listGrants(database, ada().id)).toEqual([]);
    });

    it(`is not redeemable as a device once ${when}`, async () => {
      const { database, ada } = await setup();
      const started = startDevice(database, { clientId: "narraleaf-studio", deviceName: "build box" });
      if ("error" in started) throw new Error(started.description);
      expect(decideDevice(database, started.userCode, ada(), true)).toBe(true);

      await act(database);

      expect(pollDevice(database, { deviceCode: started.deviceCode, clientId: "narraleaf-studio" })).toMatchObject({
        error: "invalid_grant",
      });
      expect(listGrants(database, ada().id)).toEqual([]);
    });
  }

  it("is left alone when it is somebody else's account that is cut off", async () => {
    const { database, ada } = await setup();
    await createUser(database, hasher, { username: "eve", password: PASSWORD });
    const { verifier, challenge } = pkce();
    const code = approved(database, ada(), challenge);
    const waiting = startDevice(database, { clientId: "narraleaf-studio" });
    if ("error" in waiting) throw new Error(waiting.description);

    revokeUserTokens(database, "eve");

    expect("error" in redeemCode(database, { code, clientId: "narraleaf-studio", redirectUri: REDIRECT, verifier })).toBe(false);
    // A device nobody has decided yet belongs to no account, and still waits.
    expect(pollDevice(database, { deviceCode: waiting.deviceCode, clientId: "narraleaf-studio" })).toMatchObject({
      error: "authorization_pending",
    });
  });
});

describe("over HTTP", () => {
  async function serve() {
    const context = await setup();
    const server = createServer(webHandler(() => ({}) as never, { console: { service: context.service } }));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const host = `127.0.0.1:${port}`;
    const ask = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
      new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
        const call = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () =>
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString() }),
          );
        });
        call.on("error", reject);
        call.end(body);
      });
    const json = { "content-type": "application/json", origin: `http://${host}` };
    const signIn = await ask("POST", "/api/console/v1/sign-in", json, JSON.stringify({ username: "ada", password: PASSWORD }));
    const cookie = /__Host-nlteam=([^;]+)/.exec(String(signIn.headers["set-cookie"]))?.[1] ?? "";
    return { ...context, host, ask, json, session: `${WEB_SESSION_COOKIE}=${cookie}` };
  }

  it("signs Studio in: authorize, approve in the console, redeem, refresh, sign the device out", async () => {
    const team = await serve();
    const { verifier, challenge } = pkce();
    const query = authorizeQuery(challenge).toString();

    const redirect = await team.ask("GET", `/oauth/authorize?${query}`);
    expect(redirect.status).toBe(302);
    expect(redirect.headers["location"]).toBe(`/console/oauth/authorize?${query}`);

    const shown = await team.ask("GET", `/api/console/v1/oauth/authorize?${query}`, { cookie: team.session });
    expect(JSON.parse(shown.body)).toEqual({ clientName: "NarraLeaf Studio", deviceName: "the studio iMac" });

    // Approving needs this server's page, not merely the cookie.
    const forged = await team.ask(
      "POST",
      "/api/console/v1/oauth/authorize",
      { "content-type": "application/json", cookie: team.session, origin: "https://evil.example" },
      JSON.stringify({ query, approve: true }),
    );
    expect(forged.status).toBe(403);

    const approvedReply = await team.ask(
      "POST",
      "/api/console/v1/oauth/authorize",
      { ...team.json, cookie: team.session },
      JSON.stringify({ query, approve: true }),
    );
    const back = new URL(JSON.parse(approvedReply.body).redirect as string);
    expect(back.origin).toBe("http://127.0.0.1:53682");
    expect(back.searchParams.get("state")).toBe("xyz");

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: back.searchParams.get("code") ?? "",
      redirect_uri: REDIRECT,
      client_id: "narraleaf-studio",
      code_verifier: verifier,
    }).toString();
    const tokens = await team.ask("POST", "/oauth/token", { "content-type": "application/x-www-form-urlencoded" }, form);
    expect(tokens.status).toBe(200);
    expect(tokens.headers["cache-control"]).toBe("no-store");
    const answer = JSON.parse(tokens.body) as { access_token: string; refresh_token: string; expires_in: number };
    // A day by default, the "studio access token (hours)" setting.
    expect(answer.expires_in).toBe(Math.min(24 * 3600, team.config.signInTokenLifetimeSeconds));

    const identified = identifyToken(team.database, team.keys, team.config, answer.access_token);
    expect(identified.kind).toBe("identified");
    const grant = identified.kind === "identified" ? identified.claims.grant : undefined;
    expect(grant).toBeDefined();

    const refreshed = await team.ask(
      "POST",
      "/oauth/token",
      { "content-type": "application/json" },
      JSON.stringify({ grant_type: "refresh_token", refresh_token: answer.refresh_token, client_id: "narraleaf-studio" }),
    );
    expect(refreshed.status).toBe(200);

    // Signing the device out refuses the token it already holds, at once.
    revokeGrant(team.database, grant ?? "", team.ada().id);
    expect(identifyToken(team.database, team.keys, team.config, answer.access_token)).toEqual({
      kind: "refused",
      reason: "revoked-grant",
    });
  });

  it("does not approve a sign-in for an account that still owes this server a second step", async () => {
    const team = await serve();
    // Switched on after ada signed in to the console, which is how it reaches
    // an account that is already there.
    setPolicy(team.database, REQUIRE_TWO_FACTOR, "true");
    const write = { ...team.json, cookie: team.session };
    const query = authorizeQuery(pkce().challenge).toString();
    const waiting = startDevice(team.database, { clientId: "narraleaf-studio", deviceName: "build box" });
    if ("error" in waiting) throw new Error(waiting.description);
    const approve = () => team.ask("POST", "/api/console/v1/oauth/authorize", write, JSON.stringify({ query, approve: true }));
    const approveDevice = () =>
      team.ask("POST", "/api/console/v1/oauth/device", write, JSON.stringify({ code: waiting.userCode, approve: true }));

    // Every other door holds this account until it has set a second step up.
    // Approving here handed Studio a token and a refresh token regardless.
    const refused = await approve();
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body)).toEqual({ error: SECOND_STEP_FIRST_MESSAGE });
    const refusedDevice = await approveDevice();
    expect(refusedDevice.status).toBe(403);
    expect(JSON.parse(refusedDevice.body)).toEqual({ error: SECOND_STEP_FIRST_MESSAGE });
    expect(pollDevice(team.database, { deviceCode: waiting.deviceCode, clientId: "narraleaf-studio" })).toMatchObject({
      error: "authorization_pending",
    });
    expect(listGrants(team.database, team.ada().id)).toEqual([]);

    // Saying no is not something to be held for.
    const denied = await team.ask("POST", "/api/console/v1/oauth/authorize", write, JSON.stringify({ query, approve: false }));
    expect(denied.status).toBe(200);

    // Set up, the same requests go through.
    const secret = beginTotp(team.database, team.ada().id);
    expect(confirmTotp(team.database, team.ada().id, totpCode(secret))).toBeDefined();
    expect((await approve()).status).toBe(200);
    expect((await approveDevice()).status).toBe(200);
  });

  it("answers a bad grant in RFC 6749's shape", async () => {
    const team = await serve();
    const reply = await team.ask(
      "POST",
      "/oauth/token",
      { "content-type": "application/x-www-form-urlencoded" },
      "grant_type=password&username=ada",
    );
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body).error).toBe("unsupported_grant_type");
  });

  it("hands out a device code pointing at the console", async () => {
    const team = await serve();
    const reply = await team.ask(
      "POST",
      "/oauth/device",
      { "content-type": "application/x-www-form-urlencoded" },
      "client_id=narraleaf-studio&device_name=build%20box",
    );
    const body = JSON.parse(reply.body) as { verification_uri: string; user_code: string };
    expect(body.verification_uri).toMatch(/\/console\/device$/);
    const shown = await team.ask("GET", `/api/console/v1/oauth/device?code=${body.user_code}`, { cookie: team.session });
    expect(JSON.parse(shown.body)).toMatchObject({ clientName: "NarraLeaf Studio", deviceName: "build box" });
  });
});
