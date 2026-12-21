import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { GrpcCallError, unaryCall } from "../src/grpc/client.js";
import {
  decodeCheckUserPermissionResponse,
  decodeExchangeExternalTokenForUserTokenResponse,
  decodeExchangeUserTokenForMultiresourceTokenResponse,
  decodeLookupUserPermissionsResponse,
  encodeCheckUserPermissionRequest,
  encodeExchangeExternalTokenForUserTokenRequest,
  encodeExchangeUserTokenForMultiresourceTokenRequest,
  encodeLookupUserPermissionsRequest,
  METHOD_CHECK_USER_PERMISSION,
  METHOD_EXCHANGE_EXTERNAL_TOKEN,
  METHOD_EXCHANGE_MULTIRESOURCE_TOKEN,
  METHOD_LOOKUP_USER_PERMISSIONS,
  type UserToken,
} from "../src/grpc/messages.js";
import type { GrpcServer } from "../src/grpc/server.js";
import {
  GRPC_PERMISSION_DENIED,
  GRPC_RESOURCE_EXHAUSTED,
  GRPC_UNAUTHENTICATED,
} from "../src/grpc/status.js";
import { describeRefusal, identifyToken } from "../src/identity/bearer.js";
import { authUrl, identityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { setAccountPolicy } from "../src/identity/accountPolicy.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { ALLOWED_NETWORKS, REQUIRE_TWO_FACTOR, setPolicy } from "../src/identity/policy.js";
import { beginTotp, confirmTotp, SECOND_STEP_FIRST_MESSAGE, totpCode } from "../src/identity/totp.js";
import { setTokenLifetimes } from "../src/identity/settings.js";
import { mintToken, verifyToken, type MintOptions } from "../src/identity/tokens.js";
import {
  createUser,
  disableUser,
  enableUser,
  requireUser,
  revokeUserTokens,
  type UserRecord,
} from "../src/identity/users.js";
import { ProjectReadings } from "../src/projects/refresh.js";
import { createProject, newProjectId, resourceIdOf } from "../src/projects/registry.js";
import { authorizationMethods, startAuthorizationService } from "../src/projects/service.js";
import { ensureCertificates } from "../src/tls/authority.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-exchange-");

const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);

/** A running service and the pieces a test needs to talk to it. */
interface Harness {
  readonly root: string;
  readonly database: DatabaseSync;
  readonly server: GrpcServer;
  readonly keys: KeyStore;
  readonly log: string[];
  /** The certificate authority, when this harness is serving TLS. */
  readonly caPem: string | undefined;
  user(username: string): Promise<UserRecord>;
  /** A token for `user`, as its own client library would present it. */
  tokenFor(user: UserRecord, options?: MintOptions): string;
  exchange(externalToken: string): Promise<UserToken | undefined>;
}

const started: Harness[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const harness = started.pop();
    if (harness === undefined) {
      continue;
    }
    await harness.server.close();
    harness.database.close();
  }
});

/**
 * A service on a free port, in plaintext or over TLS.
 *
 * The TLS form is driven through the same client with the Team server's own authority
 * as its `ca`, which is what a Studio installation does once a person has run
 * `nlteam trust --install` — with the difference that this test hands the
 * certificate over rather than asking the operating system for it.
 */
async function harness(options: { readonly tls?: boolean } = {}): Promise<Harness> {
  const root = await temporaryRoot();
  const layout = identityLayout(root);
  const database = await openMigratedDatabase(layout.databasePath);
  const keys = await KeyStore.open(layout.keysDir);
  const log: string[] = [];
  const certificates = options.tls === true ? await ensureCertificates(root) : undefined;
  const config = identityConfig();

  const server = await startAuthorizationService({
    // Port 0: the operating system picks one that is free, so a test run cannot
    // collide with a Team server the machine is already running.
    port: 0,
    database,
    keys,
    config,
    log: (line) => log.push(line),
    ...(certificates === undefined
      ? {}
      : { tls: { cert: certificates.leafCertPem, key: certificates.leafKeyPem } }),
  });

  const instance: Harness = {
    root,
    database,
    server,
    keys,
    log,
    caPem: certificates?.authority.pem,
    async user(username: string): Promise<UserRecord> {
      await createUser(database, hasher, { username, password: "a password nobody guesses" });
      return requireUser(database, username);
    },
    tokenFor(user: UserRecord, mintOptions = {}): string {
      return mintToken(user, keys.signingKey, config, mintOptions).token;
    },
    async exchange(externalToken: string): Promise<UserToken | undefined> {
      const reply = await unaryCall({
        url: server.url,
        path: METHOD_EXCHANGE_EXTERNAL_TOKEN,
        message: encodeExchangeExternalTokenForUserTokenRequest({
          externalToken,
          // Passed through by the client and read by nobody: Team knows one kind
          // of token.
          tokenType: "jwt",
        }),
        ...(certificates === undefined ? {} : { ca: certificates.authority.pem }),
        timeoutMs: 5000,
      });
      return decodeExchangeExternalTokenForUserTokenResponse(reply).userToken;
    },
  };

  started.push(instance);
  return instance;
}

describe("ExchangeExternalTokenForUserToken", () => {
  it("hands back a token issued now, not the one it was given", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const config = identityConfig();
    // Minted five minutes ago, so the one that comes back can be told apart
    // from it by when it expires. A token minted twice in the same second is
    // byte-identical — the claims are the same and RS256 is deterministic — so
    // comparing the strings would prove nothing either way.
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
    const presented = team.tokenFor(ada, { now: fiveMinutesAgo });

    const issued = await team.exchange(presented);
    const verified = verifyToken(issued?.userToken ?? "", team.keys, config);
    const before = verifyToken(presented, team.keys, config);

    // Issued now, which is what makes an exchange a check rather than a
    // renewal: the new token carries the account's state as it stands now.
    expect(verified.kind).toBe("verified");
    expect(verified.kind === "verified" && verified.claims.iat).toBeGreaterThan(
      before.kind === "verified" ? before.claims.iat : 0,
    );
    expect(issued?.expiresAt).toBe(verified.kind === "verified" ? verified.claims.exp : 0);
  });

  it("puts the origin of the auth endpoint in the token's audience", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const config = identityConfig();

    const issued = await team.exchange(team.tokenFor(ada));
    const verified = verifyToken(issued?.userToken ?? "", team.keys, config);

    // A client refuses a token whose `aud` does not name the endpoint it is
    // talking to, calling it a leak risk. Both spellings of the origin are
    // there, because the two sides of that comparison are not known to
    // normalise a trailing slash the same way.
    expect(verified.kind === "verified" && verified.claims.aud).toContain(authUrl(config));
    expect(verified.kind === "verified" && verified.claims.aud).toContain(`${authUrl(config)}/`);
    expect(verified.kind === "verified" && verified.claims.aud).toContain(config.audience);
  });

  it("names the account in the fields a client keys its state by", async () => {
    const team = await harness();
    await createUser(team.database, hasher, {
      username: "ada",
      password: "a password nobody guesses",
      displayName: "Ada Lovelace",
    });
    const ada = requireUser(team.database, "ada");

    const issued = await team.exchange(team.tokenFor(ada));

    expect(issued?.userId).toBe(ada.id);
    expect(issued?.userName).toBe("Ada Lovelace");
    // Seconds since the epoch, as an int64 — not milliseconds, and not text.
    // Milliseconds would be past this bound by three orders of magnitude even
    // with the sign-in token's thirty days allowed for.
    expect(issued?.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(issued?.expiresAt).toBeLessThan(Math.floor(Date.now() / 1000) + 31 * 24 * 60 * 60);
  });

  it("refuses a token for an account that has been disabled", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const presented = team.tokenFor(ada);
    disableUser(team.database, ada.username);

    // A status, not an empty success: an absent token on an OK reply looks to a
    // client like a server fault rather than a refusal.
    await expect(team.exchange(presented)).rejects.toThrow(GrpcCallError);
    await expect(team.exchange(presented)).rejects.toMatchObject({
      status: GRPC_UNAUTHENTICATED,
    });
    expect(team.log.some((line) => line.includes("the account is disabled"))).toBe(true);
  });

  it("refuses a token that has expired", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
    const presented = team.tokenFor(ada, { now: lastYear });

    await expect(team.exchange(presented)).rejects.toMatchObject({
      status: GRPC_UNAUTHENTICATED,
    });
    expect(team.log.some((line) => line.includes("the token has expired"))).toBe(true);
  });

  it("refuses a token signed by a key this Team server does not publish", async () => {
    const team = await harness();
    const stranger = await harness();
    const ada = await team.user("ada");
    await stranger.user("ada");

    // The same claims, signed by another Team server's key. Nothing but the signature
    // distinguishes it, which is the point.
    const presented = mintToken(ada, stranger.keys.signingKey, identityConfig()).token;

    await expect(team.exchange(presented)).rejects.toMatchObject({
      status: GRPC_UNAUTHENTICATED,
    });
    expect(team.log.some((line) => line.includes("no published key"))).toBe(true);
  });

  it("refuses a token issued before the account's access was revoked", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const presented = team.tokenFor(ada);
    // Disabling bumps the epoch as well as setting disabled_at, so the account
    // is enabled again to leave the epoch as the only thing refusing this.
    disableUser(team.database, ada.username);
    enableUser(team.database, ada.username);

    await expect(team.exchange(presented)).rejects.toMatchObject({
      status: GRPC_UNAUTHENTICATED,
    });
    expect(team.log.some((line) => line.includes("before the account's access was revoked"))).toBe(
      true,
    );
  });

  it("refuses a token that revoking made stale, and takes a fresh one from that account", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const presented = team.tokenFor(ada);

    revokeUserTokens(team.database, ada.username);

    await expect(team.exchange(presented)).rejects.toMatchObject({
      status: GRPC_UNAUTHENTICATED,
    });
    expect(team.log.some((line) => line.includes("before the account's access was revoked"))).toBe(
      true,
    );

    // Nothing about the account changed but the epoch, so a token minted after
    // it is taken. That is what makes revoking cost the person one sign-in
    // rather than costing an operator two commands and a decision in between.
    const issued = await team.exchange(team.tokenFor(requireUser(team.database, ada.username)));

    expect(verifyToken(issued?.userToken ?? "", team.keys, identityConfig()).kind).toBe("verified");
  });

  it("refuses a request carrying no token at all", async () => {
    const team = await harness();

    await expect(team.exchange("")).rejects.toMatchObject({ status: GRPC_UNAUTHENTICATED });
  });

  it("says nothing about which check failed", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    disableUser(team.database, ada.username);

    const failure = await team.exchange(team.tokenFor(ada)).catch((error: unknown) => error);

    // The distinctions are in Team's log and nowhere else: this is the one
    // method reachable by anybody who can open a socket to the endpoint.
    expect(failure).toBeInstanceOf(GrpcCallError);
    expect((failure as GrpcCallError).statusMessage).toBe(
      "the token presented for exchange was not accepted",
    );
  });
});

/**
 * The claims of a token, as a verifier reads them off the wire.
 *
 * Read from the encoded token rather than from what minted it, because the
 * `resources` claim is one loreserver reads and Team's own verifier does not
 * return — a check against the parsed claim object would not see it.
 */
function claimsOf(token: string): Record<string, unknown> {
  const payload = token.split(".")[1] ?? "";
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
}

describe("the resources claim", () => {
  it("names every project this server holds, with what an account may do", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "harbour",
      createdBy: ada.id,
    });

    const issued = await team.exchange(team.tokenFor(ada));
    const claims = claimsOf(issued?.userToken ?? "");

    // Not decoration. A client authorizes its data connection with this token,
    // and loreserver refuses one that arrives with no `resources` — the token
    // decodes, is logged as `resources: None`, and the connection answers
    // AuthorizationFailure. The client reports "Not authorized to access
    // repository" and nothing anywhere names the missing claim.
    expect(claims["resources"]).toEqual([
      { resource_id: resourceIdOf(project.id), permission: ["read", "write"] },
    ]);
  });

  it("is a list of objects, because a list of strings will not decode", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    createProject(team.database, { id: newProjectId(), name: "harbour", createdBy: ada.id });

    const issued = await team.exchange(team.tokenFor(ada));
    const resources = claimsOf(issued?.userToken ?? "")["resources"];

    // loreserver deserializes this into Vec<ResourcePermission>, whose fields
    // it names `resource_id` and `permission`. Given plain strings it fails to
    // decode the whole token, and its log shows "Decoding JWT token" with
    // nothing after it.
    expect(Array.isArray(resources)).toBe(true);
    for (const entry of resources as unknown[]) {
      expect(typeof entry).toBe("object");
      expect(Object.keys(entry as object).sort()).toEqual(["permission", "resource_id"]);
    }
  });

  it("is empty on a server with no projects, rather than absent", async () => {
    const team = await harness();
    const bob = await team.user("bob");

    const issued = await team.exchange(team.tokenFor(bob));

    expect(claimsOf(issued?.userToken ?? "")["resources"]).toEqual([]);
  });

  it("is not on a token minted for anything else", async () => {
    const team = await harness();
    const ada = await team.user("ada");

    // `nlteam token mint` opens no data connection, so it names no resources.
    expect(claimsOf(team.tokenFor(ada))).not.toHaveProperty("resources");
  });
});

describe("ExchangeUserTokenForMultiresourceToken", () => {
  /** Ask for a token covering some resources, as a client does before a clone. */
  async function multiresource(
    team: Harness,
    token: string,
    resourceIds: readonly string[],
  ): Promise<UserToken | undefined> {
    const reply = await unaryCall({
      url: team.server.url,
      path: METHOD_EXCHANGE_MULTIRESOURCE_TOKEN,
      message: encodeExchangeUserTokenForMultiresourceTokenRequest({ resourceIds }),
      authorization: `Bearer ${token}`,
      ...(team.caPem === undefined ? {} : { ca: team.caPem }),
      timeoutMs: 5000,
    });
    return decodeExchangeUserTokenForMultiresourceTokenResponse(reply).token;
  }

  it("hands back a token naming the resources that were asked for", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "harbour",
      createdBy: ada.id,
    });
    const resource = resourceIdOf(project.id);

    const issued = await multiresource(team, team.tokenFor(ada), [resource]);

    expect(issued?.userId).toBe(ada.id);
    expect(claimsOf(issued?.userToken ?? "")["resources"]).toEqual([
      { resource_id: resource, permission: ["read", "write"] },
    ]);
  });

  it("hands one to an account that did not make the project", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const bob = await team.user("bob");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "harbour",
      createdBy: ada.id,
    });

    // Every account of this server reaches every project on it, so who made
    // one is not part of the question being asked here.
    const issued = await multiresource(team, team.tokenFor(bob), [resourceIdOf(project.id)]);

    expect(claimsOf(issued?.userToken ?? "")["resources"]).toEqual([
      { resource_id: resourceIdOf(project.id), permission: ["read", "write"] },
    ]);
    expect(team.log.some((line) => line.includes("multiresource bob"))).toBe(true);
  });

  it("refuses a resource that is not a project on this Team server", async () => {
    const team = await harness();
    const ada = await team.user("ada");

    await expect(multiresource(team, team.tokenFor(ada), ["not-a-resource"])).rejects.toMatchObject({
      status: GRPC_PERMISSION_DENIED,
    });
  });

  it("refuses a caller it cannot identify", async () => {
    const team = await harness();

    await expect(multiresource(team, "not a token", ["urc-whatever"])).rejects.toMatchObject({
      status: GRPC_UNAUTHENTICATED,
    });
  });

  it("refuses a request naming more resources than it will mint a token for", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const many = Array.from({ length: 5000 }, (_, index) => `urc-${index}`);

    // Every id in the list would otherwise become a claim in a token this
    // signs, so the length of the list decides how much one request costs.
    await expect(multiresource(team, team.tokenFor(ada), many)).rejects.toMatchObject({
      status: GRPC_RESOURCE_EXHAUSTED,
    });
  });

  it("lasts minutes, where the token signed in with lasts a month", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "harbour",
      createdBy: ada.id,
    });

    const signIn = await team.exchange(team.tokenFor(ada));
    const repository = await multiresource(team, team.tokenFor(ada), [resourceIdOf(project.id)]);

    // Two lifetimes and not one number used twice. Team is asked about the
    // sign-in token every time it matters, so revoking reaches it; this one
    // goes to loreserver's data plane, which checks it for itself, and its
    // expiry is the only thing that ends it.
    const now = Math.floor(Date.now() / 1000);
    expect((signIn?.expiresAt ?? 0) - now).toBeGreaterThan(29 * 24 * 60 * 60);
    expect((repository?.expiresAt ?? 0) - now).toBeGreaterThan(14 * 60);
    expect((repository?.expiresAt ?? 0) - now).toBeLessThanOrEqual(15 * 60);
  });

  it("takes the lifetime from the database as it mints, not from when Team started", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "harbour",
      createdBy: ada.id,
    });

    // The service is already running and has already answered a call. A Team server
    // that read the setting once would go on issuing quarter-hour tokens here,
    // and the only way to find out would be to restart it and watch.
    await multiresource(team, team.tokenFor(ada), [resourceIdOf(project.id)]);
    setTokenLifetimes(team.database, { repositoryTokenLifetimeSeconds: 120 });
    const issued = await multiresource(team, team.tokenFor(ada), [resourceIdOf(project.id)]);

    const now = Math.floor(Date.now() / 1000);
    expect((issued?.expiresAt ?? 0) - now).toBeGreaterThan(60);
    expect((issued?.expiresAt ?? 0) - now).toBeLessThanOrEqual(120);
  });

  it("covers every resource asked for at once", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const first = createProject(team.database, {
      id: newProjectId(),
      name: "harbour",
      createdBy: ada.id,
    });
    const second = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      createdBy: ada.id,
    });
    const resources = [resourceIdOf(first.id), resourceIdOf(second.id)];

    const issued = await multiresource(team, team.tokenFor(ada), resources);

    expect(
      (claimsOf(issued?.userToken ?? "")["resources"] as { resource_id: string }[]).map(
        (entry) => entry.resource_id,
      ),
    ).toEqual(resources);
  });
});

describe("a token for a repository's data connection", () => {
  /** A project, and the fifteen-minute token a client is handed to open its data connection. */
  async function withRepositoryToken() {
    const team = await harness();
    const ada = await team.user("ada");
    const project = createProject(team.database, { id: newProjectId(), name: "harbour", createdBy: ada.id });
    const resource = resourceIdOf(project.id);
    const reply = await unaryCall({
      url: team.server.url,
      path: METHOD_EXCHANGE_MULTIRESOURCE_TOKEN,
      message: encodeExchangeUserTokenForMultiresourceTokenRequest({ resourceIds: [resource] }),
      authorization: `Bearer ${team.tokenFor(ada)}`,
      timeoutMs: 5000,
    });
    const repository = decodeExchangeUserTokenForMultiresourceTokenResponse(reply).token?.userToken ?? "";
    return { team, ada, resource, repository };
  }

  it("says what it is for, where a sign-in token says nothing", async () => {
    const { team, ada, repository } = await withRepositoryToken();

    expect(claimsOf(repository)["use"]).toBe("repository");
    // Absent rather than "sign-in", so every token already in somebody's hands
    // reads as what it has always been.
    expect(claimsOf(team.tokenFor(ada))).not.toHaveProperty("use");
    const signIn = await team.exchange(team.tokenFor(ada));
    expect(claimsOf(signIn?.userToken ?? "")).not.toHaveProperty("use");
  });

  it("is not taken as a sign-in, so it cannot be traded for a token that lasts a month", async () => {
    const { team, repository } = await withRepositoryToken();

    // What this token is presented to is the data plane, and whoever reads it
    // there holds it for a quarter of an hour. Exchanged here it was good for
    // thirty days, and for another thirty every time it was exchanged again.
    await expect(team.exchange(repository)).rejects.toMatchObject({
      status: GRPC_UNAUTHENTICATED,
      statusMessage: "the token presented for exchange was not accepted",
    });
    expect(team.log.some((line) => line.includes("not for signing in"))).toBe(true);
  });

  it("does not buy another one like it", async () => {
    const { team, resource, repository } = await withRepositoryToken();

    await expect(
      unaryCall({
        url: team.server.url,
        path: METHOD_EXCHANGE_MULTIRESOURCE_TOKEN,
        message: encodeExchangeUserTokenForMultiresourceTokenRequest({ resourceIds: [resource] }),
        authorization: `Bearer ${repository}`,
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ status: GRPC_UNAUTHENTICATED });
  });

  it("still answers the questions the version-control server asks about whoever presented it", async () => {
    const { team, resource, repository } = await withRepositoryToken();
    const authorization = `Bearer ${repository}`;

    // loreserver forwards whatever arrived on the data plane, which is this.
    const checked = decodeCheckUserPermissionResponse(
      await unaryCall({
        url: team.server.url,
        path: METHOD_CHECK_USER_PERMISSION,
        message: encodeCheckUserPermissionRequest({ resourceIds: [resource] }),
        authorization,
        timeoutMs: 5000,
      }),
    );
    expect(checked.allowed.map((entry) => entry.resourceId)).toEqual([resource]);

    const listed = decodeLookupUserPermissionsResponse(
      await unaryCall({
        url: team.server.url,
        path: METHOD_LOOKUP_USER_PERMISSIONS,
        message: encodeLookupUserPermissionsRequest({ resourceFilter: "" }),
        authorization,
        timeoutMs: 5000,
      }),
    );
    expect(listed.permissions.map((entry) => entry.resourceId)).toEqual([resource]);
  });

  it("is not what this server's own reader signs in with", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const project = createProject(team.database, { id: newProjectId(), name: "harbour", createdBy: ada.id });
    const readings = new ProjectReadings({ root: team.root, database: team.database, config: identityConfig() });

    // The version-control library signs in at this endpoint with whatever the
    // reader hands it, exactly as a Studio installation's does. A reader that
    // minted a repository token for that would be refused here, and every
    // read of every project would fail as "not authorized".
    const reach = await readings.workingCopyOptions(project.id);
    expect(reach?.token).toBeDefined();
    const issued = await team.exchange(reach?.token ?? "");
    expect(issued?.userId).toBe(ada.id);
  });
});

describe("the token this server's own reader signs in with", () => {
  /** A project, and what the reader hands the version-control library to read it. */
  async function withReaderToken() {
    const team = await harness();
    const ada = await team.user("ada");
    const project = createProject(team.database, { id: newProjectId(), name: "harbour", createdBy: ada.id });
    const readings = new ProjectReadings({ root: team.root, database: team.database, config: identityConfig() });
    const reader = (await readings.workingCopyOptions(project.id))?.token ?? "";
    return { team, ada, resource: resourceIdOf(project.id), reader };
  }

  it("says it is the reader's, and so does the session it is exchanged for", async () => {
    const { team, ada, reader } = await withReaderToken();

    expect(claimsOf(reader)["use"]).toBe("reader");
    const session = await team.exchange(reader);
    expect(session?.userId).toBe(ada.id);
    // Carried across the exchange, or the token the library keeps and comes
    // back with would be a person's sign-in again.
    expect(claimsOf(session?.userToken ?? "")["use"]).toBe("reader");
  });

  it("goes the whole way a read goes: a session, a repository token, and loreserver's question", async () => {
    const { team, resource, reader } = await withReaderToken();
    const session = (await team.exchange(reader))?.userToken ?? "";

    const reply = await unaryCall({
      url: team.server.url,
      path: METHOD_EXCHANGE_MULTIRESOURCE_TOKEN,
      message: encodeExchangeUserTokenForMultiresourceTokenRequest({ resourceIds: [resource] }),
      authorization: `Bearer ${session}`,
      timeoutMs: 5000,
    });
    const repository = decodeExchangeUserTokenForMultiresourceTokenResponse(reply).token?.userToken ?? "";
    // What goes to the data plane is a repository token like anybody's.
    expect(claimsOf(repository)["use"]).toBe("repository");

    // loreserver forwards whichever of them it was shown, so all three answer.
    for (const token of [reader, session, repository]) {
      const checked = decodeCheckUserPermissionResponse(
        await unaryCall({
          url: team.server.url,
          path: METHOD_CHECK_USER_PERMISSION,
          message: encodeCheckUserPermissionRequest({ resourceIds: [resource] }),
          authorization: `Bearer ${token}`,
          timeoutMs: 5000,
        }),
      );
      expect(checked.allowed.map((entry) => entry.resourceId)).toEqual([resource]);
    }
  });

  it("is not a way to be the project's owner anywhere a person signs in", async () => {
    const { team, reader } = await withReaderToken();
    const session = (await team.exchange(reader))?.userToken ?? "";
    const keys = team.keys;

    // The library keeps the session in a file under this server's root. It
    // names a person, the project's owner, and it has to be worth nothing to
    // whoever reads that file except the reads it was made for: no session on
    // the socket, no bearer on an HTTP route.
    for (const token of [reader, session]) {
      expect(identifyToken(team.database, keys, identityConfig(), token)).toEqual({
        kind: "refused",
        reason: "reader-token",
      });
    }
    expect(describeRefusal("reader-token")).toContain("not for signing in");
  });
});

describe("how long an exchanged token lasts", () => {
  const exp = (token: string | undefined): number => Number(claimsOf(token ?? "")["exp"]);

  it("is never longer than the token that was presented had left", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    // A day, which is what a browser sign-in is given unless the operator says
    // otherwise. The exchange used to answer it with thirty.
    const presented = team.tokenFor(ada, { lifetimeSeconds: 24 * 60 * 60 });

    const issued = await team.exchange(presented);

    expect(exp(issued?.userToken)).toBeLessThanOrEqual(exp(presented));
    expect(issued?.expiresAt).toBe(exp(issued?.userToken));
    // And not cut short either: it is the presented token's own expiry.
    expect(exp(issued?.userToken)).toBeGreaterThanOrEqual(exp(presented) - 1);
  });

  it("does not grow by being exchanged again and again", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const presented = team.tokenFor(ada, { lifetimeSeconds: 3600 });

    let held = presented;
    for (let turn = 0; turn < 3; turn += 1) {
      held = (await team.exchange(held))?.userToken ?? "";
    }

    // Renewing itself for ever is what a lifetime is there to prevent, and an
    // exchange that minted afresh at full length was exactly that.
    expect(exp(held)).toBeLessThanOrEqual(exp(presented));
  });

  it("is still the whole sign-in lifetime for a token that has all of it left", async () => {
    const team = await harness();
    const ada = await team.user("ada");

    const issued = await team.exchange(team.tokenFor(ada));

    const now = Math.floor(Date.now() / 1000);
    expect((issued?.expiresAt ?? 0) - now).toBeGreaterThan(30 * 24 * 60 * 60 - 60);
  });

  it("is never past the sign-in lifetime as it is stored now, however long the presented token has", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const presented = team.tokenFor(ada);
    setTokenLifetimes(team.database, { signInTokenLifetimeSeconds: 3600 });

    const issued = await team.exchange(presented);

    const now = Math.floor(Date.now() / 1000);
    expect((issued?.expiresAt ?? 0) - now).toBeLessThanOrEqual(3600);
  });
});

describe("an account that still owes this server a second step", () => {
  /** Two-step sign-in asked of everybody, an account that has none, and a project of its own. */
  async function owing() {
    const team = await harness();
    const ada = await team.user("ada");
    const project = createProject(team.database, { id: newProjectId(), name: "harbour", createdBy: ada.id });
    // Minted first: a token from before the switch was thrown is what Studio
    // is still holding when it is.
    const held = team.tokenFor(ada);
    setPolicy(team.database, REQUIRE_TWO_FACTOR, "true");
    const multiresource = (token: string): Promise<Buffer> =>
      unaryCall({
        url: team.server.url,
        path: METHOD_EXCHANGE_MULTIRESOURCE_TOKEN,
        message: encodeExchangeUserTokenForMultiresourceTokenRequest({ resourceIds: [resourceIdOf(project.id)] }),
        authorization: `Bearer ${token}`,
        timeoutMs: 5000,
      });
    return { team, ada, project, held, multiresource };
  }

  it("is given neither a session nor a repository token until it has set one up", async () => {
    const { team, ada, held, multiresource } = await owing();
    const refusal = { status: GRPC_PERMISSION_DENIED, statusMessage: SECOND_STEP_FIRST_MESSAGE };

    // The socket and the password door both hold this account. These two were
    // open, and they are the whole of what version control needs.
    await expect(team.exchange(held)).rejects.toMatchObject(refusal);
    await expect(multiresource(held)).rejects.toMatchObject(refusal);
    expect(team.log.filter((line) => line.includes("two-step sign-in is required"))).toHaveLength(2);

    const secret = beginTotp(team.database, ada.id);
    expect(confirmTotp(team.database, ada.id, totpCode(secret))).toBeDefined();
    const session = await team.exchange(held);
    expect(session?.userId).toBe(ada.id);
    await expect(multiresource(session?.userToken ?? "")).resolves.toBeDefined();
  });

  it("is asked when the requirement is its own, and nobody else is", async () => {
    const team = await harness();
    const ada = await team.user("ada");
    const bob = await team.user("bob");
    setAccountPolicy(team.database, ada.id, { policy: { requireTwoFactor: true } }, "root");

    await expect(team.exchange(team.tokenFor(ada))).rejects.toMatchObject({ status: GRPC_PERMISSION_DENIED });
    expect((await team.exchange(team.tokenFor(bob)))?.userId).toBe(bob.id);
  });

  it("does not hold a service account, which nobody signs in to and so has no second step to set up", async () => {
    const team = await harness();
    const robot = await createUser(team.database, hasher, {
      username: "build-robot",
      password: "a password nobody guesses",
      displayName: "Build robot",
      isServiceAccount: true,
    });
    setPolicy(team.database, REQUIRE_TWO_FACTOR, "true");

    expect((await team.exchange(team.tokenFor(robot)))?.userId).toBe(robot.id);
  });

  it("does not hold this server's own reader, which is not that person signing in", async () => {
    const { team, ada, project, multiresource } = await owing();
    const readings = new ProjectReadings({ root: team.root, database: team.database, config: identityConfig() });
    const reader = (await readings.workingCopyOptions(project.id))?.token ?? "";

    // Read as ada because ada may open the repository. Whether ada has got
    // round to an authenticator app does not decide whether this server can
    // show the project's files to everybody else.
    const session = await team.exchange(reader);
    expect(session?.userId).toBe(ada.id);
    await expect(multiresource(session?.userToken ?? "")).resolves.toBeDefined();
  });
});

describe("the networks this server takes requests from", () => {
  const ELSEWHERE = "this server does not take requests from your network";

  /** A server that names its networks, and the two exchanges asked from wherever a test says. */
  async function fenced() {
    const team = await harness();
    const ada = await team.user("ada");
    const project = createProject(team.database, { id: newProjectId(), name: "harbour", createdBy: ada.id });
    const resource = resourceIdOf(project.id);
    setPolicy(team.database, ALLOWED_NETWORKS, "198.51.100.0/24, 2001:db8::/32");
    // The methods themselves, handed a call as the listener would compose it:
    // a test's own connection always arrives from the loopback, which is the
    // one place that is never fenced out.
    const methods = authorizationMethods({
      database: team.database,
      keys: team.keys,
      config: identityConfig(),
      log: (line) => team.log.push(line),
    });
    const ask = (path: string, peer: string, message: Buffer, authorization?: string): Promise<Buffer> =>
      Promise.resolve().then(() => methods[path]!({ path, peer, message, authorization }));
    const exchangeFrom = (peer: string, token = team.tokenFor(ada)): Promise<Buffer> =>
      ask(
        METHOD_EXCHANGE_EXTERNAL_TOKEN,
        peer,
        encodeExchangeExternalTokenForUserTokenRequest({ externalToken: token, tokenType: "jwt" }),
      );
    const multiresourceFrom = (peer: string, token = team.tokenFor(ada)): Promise<Buffer> =>
      ask(
        METHOD_EXCHANGE_MULTIRESOURCE_TOKEN,
        peer,
        encodeExchangeUserTokenForMultiresourceTokenRequest({ resourceIds: [resource] }),
        `Bearer ${token}`,
      );
    return { team, ada, project, resource, ask, exchangeFrom, multiresourceFrom };
  }

  it("fences the two exchanges as it fences the console and the socket", async () => {
    const { team, exchangeFrom, multiresourceFrom } = await fenced();
    const refusal = { status: GRPC_PERMISSION_DENIED, message: ELSEWHERE };

    // A token is what these two take, and a token is what leaves the building:
    // in a laptop bag, in a build log. The fence is there so that one carried
    // off is worth nothing from outside, and here it was worth a session.
    await expect(exchangeFrom("203.0.113.9:40000")).rejects.toMatchObject(refusal);
    await expect(multiresourceFrom("203.0.113.9:40000")).rejects.toMatchObject(refusal);
    expect(team.log.filter((line) => line.includes("not a network this server takes requests from"))).toHaveLength(2);

    await expect(exchangeFrom("198.51.100.7:40000")).resolves.toBeDefined();
    await expect(multiresourceFrom("198.51.100.7:40000")).resolves.toBeDefined();
  });

  it("reads the address out of a peer whose address has colons of its own", async () => {
    const { exchangeFrom } = await fenced();

    // `address:port`, and an IPv6 address is mostly colons.
    await expect(exchangeFrom("2001:db8::5:40000")).resolves.toBeDefined();
    await expect(exchangeFrom("2001:db9::5:40000")).rejects.toMatchObject({ status: GRPC_PERMISSION_DENIED });
    // An IPv4 caller as a dual-stack listener reports it.
    await expect(exchangeFrom("::ffff:198.51.100.7:40000")).resolves.toBeDefined();
    await expect(exchangeFrom("::ffff:203.0.113.9:40000")).rejects.toMatchObject({ status: GRPC_PERMISSION_DENIED });
    // The machine itself, always, as everywhere else.
    await expect(exchangeFrom("127.0.0.1:40000")).resolves.toBeDefined();
    await expect(exchangeFrom("::1:40000")).resolves.toBeDefined();
    // A connection that had gone before its address was read came from nowhere allowed.
    await expect(exchangeFrom("?:0")).rejects.toMatchObject({ status: GRPC_PERMISSION_DENIED });
  });

  it("takes everybody when no network is named", async () => {
    const { team, exchangeFrom, multiresourceFrom } = await fenced();
    setPolicy(team.database, ALLOWED_NETWORKS, "");

    await expect(exchangeFrom("203.0.113.9:40000")).resolves.toBeDefined();
    await expect(multiresourceFrom("203.0.113.9:40000")).resolves.toBeDefined();
  });

  it("still answers the version-control server, wherever it asks from", async () => {
    const { team, ada, resource, ask } = await fenced();
    const authorization = `Bearer ${team.tokenFor(ada)}`;

    // These are loreserver asking about a caller, not the caller. Where
    // loreserver runs is the operator's business and not a network to fence.
    const checked = decodeCheckUserPermissionResponse(
      await ask(
        METHOD_CHECK_USER_PERMISSION,
        "203.0.113.9:40000",
        encodeCheckUserPermissionRequest({ resourceIds: [resource] }),
        authorization,
      ),
    );
    expect(checked.allowed.map((entry) => entry.resourceId)).toEqual([resource]);
    const listed = decodeLookupUserPermissionsResponse(
      await ask(
        METHOD_LOOKUP_USER_PERMISSIONS,
        "203.0.113.9:40000",
        encodeLookupUserPermissionsRequest({ resourceFilter: "" }),
        authorization,
      ),
    );
    expect(listed.permissions.map((entry) => entry.resourceId)).toEqual([resource]);
  });

  it("does not fence this server's own reader out of its own repositories", async () => {
    const { team, project, exchangeFrom, multiresourceFrom } = await fenced();
    const readings = new ProjectReadings({ root: team.root, database: team.database, config: identityConfig() });
    const reader = (await readings.workingCopyOptions(project.id))?.token ?? "";

    // The reader signs in at the address clients are told, which is this
    // server's public one. From the machine that is its own address, or its
    // router's, and neither need be a network anybody thought to name.
    const session = decodeExchangeExternalTokenForUserTokenResponse(await exchangeFrom("203.0.113.9:40000", reader));
    await expect(multiresourceFrom("203.0.113.9:40000", session.userToken?.userToken ?? "")).resolves.toBeDefined();
  });
});

describe("the same service over TLS", () => {
  it("completes a handshake and answers an exchange", async () => {
    const team = await harness({ tls: true });
    const ada = await team.user("ada");

    expect(team.server.url.startsWith("https://")).toBe(true);
    const issued = await team.exchange(team.tokenFor(ada));

    expect(issued?.userId).toBe(ada.id);
    expect(verifyToken(issued?.userToken ?? "", team.keys, identityConfig()).kind).toBe("verified");
  });

  it("cannot be reached by a client that does not have the authority", async () => {
    const team = await harness({ tls: true });
    const ada = await team.user("ada");

    // No `ca`, so node falls back to the host's own trust store — which is
    // exactly the state a Studio installation is in before `nlteam trust`.
    await expect(
      unaryCall({
        url: team.server.url,
        path: METHOD_EXCHANGE_EXTERNAL_TOKEN,
        message: encodeExchangeExternalTokenForUserTokenRequest({
          externalToken: team.tokenFor(ada),
          tokenType: "jwt",
        }),
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/self-signed|unable to (verify|get)/i);
  });
});
