/**
 * A session, end to end.
 *
 * Driven with node's own WebSocket client rather than anything out of src, on
 * purpose: a client written beside the server agrees with it about the parts
 * both got wrong. What is asserted here is the door, the shape of the opening
 * frame, what a call answers, what a subscription is told, and the one thing a
 * request-and-response API could never do - somebody else's write arriving on a
 * connection that did not make it.
 *
 * Plain HTTP rather than TLS. What TLS decides on this listener is who may
 * connect at all, and that is settled in tests/certificates.test.ts and by the
 * one measured fact this design rests on: the `upgrade` event does fire on the
 * HTTP/2 secure listener that `allowHTTP1` puts in front of the same port. What
 * is left over is the protocol, and the protocol does not know which it is on.
 */
import { POLICIES } from "../src/identity/policy.js";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  decodeRepositoryCreateRequest,
  decodeRepositoryGetRequest,
  encodeRepositoryResponse,
  METHOD_REPOSITORY_CREATE,
  METHOD_REPOSITORY_GET,
} from "../src/grpc/messages.js";
import { GrpcServer } from "../src/grpc/server.js";
import { GRPC_NOT_FOUND, GrpcStatusError } from "../src/grpc/status.js";
import { identityConfig, type IdentityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { mintToken } from "../src/identity/tokens.js";
import { recordDecision } from "../src/identity/audit.js";
import {
  addComment,
  createThread,
  listThreads,
  threadComments,
} from "../src/comments/store.js";
import {
  countOverlay,
  listOverlay,
  PROJECT_OVERLAY_LIMIT,
  putOverlay,
} from "../src/overlay/store.js";
import { keyAnswer } from "../src/team/methods/admin.js";
import { MAXIMUM_PAGE } from "../src/team/methods/comments.js";
import { MAXIMUM_LIMIT } from "../src/team/methods/overlay.js";
import {
  ADMIN_ROLE,
  createUser,
  disableUser,
  DISPLAY_NAME_LIMIT,
  DISPLAY_NAME_REFUSAL,
  EMAIL_LIMIT,
  EMAIL_REFUSAL,
  findUser,
  listUsers,
  requireUser,
  revokeUserTokens,
  setAdmin,
} from "../src/identity/users.js";
import { ProjectReadings } from "../src/projects/refresh.js";
import {
  editableAreas,
  mayOpenRepository,
  removeProjectMember,
  repositoryRefusalOf,
  seedProjectMembers,
  setProjectMember,
} from "../src/projects/members.js";
import { TEAM_PERMISSION_TEMPLATES, TEAM_PROJECT_AREAS, teamTemplateOf } from "../protocol/src/index.js";
import { versionsOf } from "../src/authority/versions.js";
import { setWebhookFetch } from "../src/collab/webhooks.js";
import { setProjectAccess, setProjectCreators, setProjectDeleters } from "../src/identity/settings.js";
import { ProjectAuthorities } from "../src/authority/manager.js";
import { ProjectAuthority } from "../src/authority/projectAuthority.js";
import {
  approveAuthorization,
  checkAuthorizeRequest,
  grantIsLive,
  redeemCode,
  type AuthorizeRequest,
} from "../src/identity/oauth.js";
import { createHash } from "node:crypto";
import { createApiToken } from "../src/identity/apitokens.js";
import { ACCESS_ASKS_PER_HOUR } from "../src/collab/access.js";
import {
  createProject,
  forgetProject,
  IMPORT_PREFIX,
  listProjects,
  newProjectId,
} from "../src/projects/registry.js";
import { discoveryDocument, type DiscoveryDocument } from "../src/identity/discovery.js";
import { COORDINATION_CAPABILITIES } from "../src/team/collaboration.js";
import { createTeamSocket, teamMethods, type TeamSocket } from "../src/team/endpoint.js";
import {
  ANCHOR_FIELD_LIMIT,
  ANSWER_BYTES_LIMIT,
  COMMENT_BODY_LIMIT,
  INSTANCE_FIELD_LIMIT,
  PAGE_BYTES_LIMIT,
  SUGGESTION_LIMIT,
  TEAM_METHODS,
  TEAM_SOCKET_PATH,
  liveTopic,
  projectClientsTopic,
  projectDocTopic,
  projectLiveTopic,
  projectOverlayTopic,
  projectThreadsTopic,
  projectTopic,
  TOPIC_ADMIN_KEYS,
  TOPIC_ADMIN_REFUSALS,
  TOPIC_ADMIN_SETTINGS,
  TOPIC_ADMIN_USERS,
  TOPIC_PROJECTS,
  type TeamHelloFrame,
} from "../src/team/protocol.js";
import type { TeamService } from "../src/team/service.js";
import { serverStatus, STATUS_FRESHNESS_MS } from "../src/team/status.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-session-");

/** Cheap parameters: nothing here is about what a hash costs. */
const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);

const openServers: Server[] = [];
const openDatabases: DatabaseSync[] = [];
const openClients: Client[] = [];
const openLoreservers: GrpcServer[] = [];

afterEach(async () => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
  while (openLoreservers.length > 0) {
    await openLoreservers.pop()?.close();
  }
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (openDatabases.length > 0) {
    openDatabases.pop()?.close();
  }
});

interface Harness {
  readonly origin: string;
  readonly database: DatabaseSync;
  readonly keys: KeyStore;
  readonly config: IdentityConfig;
  readonly service: TeamService;
  readonly socket: TeamSocket;
  readonly tokenFor: (username: string) => string;
  readonly connect: (token: string) => Promise<Client>;
}

/**
 * What a harness is given beyond the identity it makes for itself.
 *
 * A function where the reader has to be the real one: `ProjectReadings` needs the
 * database and the storage root this harness makes, and a test that handed one in
 * from outside would be reading a different server's repositories.
 */
type ServiceFor =
  | Partial<TeamService>
  | ((of: {
      root: string;
      database: DatabaseSync;
      config: IdentityConfig;
    }) => Partial<TeamService>);

async function harness(extra: ServiceFor = {}): Promise<Harness> {
  const root = await temporaryRoot();
  const layout = identityLayout(root);
  const database = await openMigratedDatabase(layout.databasePath);
  openDatabases.push(database);
  const keys = await KeyStore.open(layout.keysDir);
  const config = identityConfig({});

  const service: TeamService = {
    database,
    keys,
    config,
    root,
    // Borrowed and given back, like the health port below and for a sharper
    // reason: several tests here assert that adopting a repository asks
    // loreserver for nothing, and the whole of that assertion is that nothing
    // answers on this port. Naming loreserver's usual one would leave those
    // tests green and meaningless on any machine with a Team server running,
    // which is where a regression would most want to hide.
    dataPort: await unusedPort(),
    // A port this process held just long enough to learn its number and then
    // let go of, so a status gathered here reports a loreserver that is not
    // answering - which is the truth about a harness that never started one.
    // Not the port loreserver ordinarily uses: anybody running a Team server on
    // the machine the tests run on would have one answering there, and a test
    // that passes only where nothing else is running is a test that fails for
    // the person most likely to be running one.
    healthPort: await unusedPort(),
    // Whatever a test wants this server to have read out of a repository. Most
    // want none, which is a server that has not got round to one yet - a state
    // the overlay methods have to answer honestly rather than as "empty".
    ...(typeof extra === "function" ? extra({ root, database, config }) : extra),
  };
  const socket = createTeamSocket({ service, version: "0.0.0-test", host: "127.0.0.1" });

  const server = createServer((_request, response) => {
    response.writeHead(404).end();
  });
  server.on("upgrade", (upgrade, raw, head) => {
    if (!socket.handleUpgrade(upgrade, raw, head)) {
      raw.destroy();
    }
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const origin = `127.0.0.1:${port}`;

  const tokenFor = (username: string): string =>
    mintToken(requireUser(database, username), keys.signingKey, config, {
      purpose: "sign-in",
    }).token;

  return {
    origin,
    database,
    keys,
    config,
    service,
    socket,
    tokenFor,
    connect: async (token: string) => {
      const client = await open(`ws://${origin}${TEAM_SOCKET_PATH}`, token);
      openClients.push(client);
      return client;
    },
  };
}

async function account(
  database: DatabaseSync,
  username: string,
  extra: {
    displayName?: string;
    email?: string;
    groups?: readonly string[];
    isServiceAccount?: boolean;
  } = {},
): Promise<string> {
  const user = await createUser(database, hasher, {
    username,
    password: "a password nobody guesses",
    displayName: username,
    ...extra,
  });
  return user.id;
}

/* --------------------------------------------------------------- a client */

interface Waiting {
  resolve: (value: { value?: unknown; code?: string; message?: string; seq?: number }) => void;
}

/** Everything a test does with a session, over node's own WebSocket. */
/**
 * The `kind` of the one event a client has been told about.
 *
 * Written out rather than reached for inline. The inline form was
 * `(client.events[0]?.payload as { kind: string }).kind`, which reads as careful
 * and is not: where there is no event the optional chain answers `undefined`
 * and the `.kind` after it throws, so an assertion about which event arrived
 * fails as a TypeError about something else entirely.
 */
function firstEventKind(client: Client): string {
  const [first] = client.events;
  if (first === undefined) {
    throw new Error("the client was told nothing, and something was expected");
  }
  return (first.payload as { kind: string }).kind;
}

class Client {
  readonly events: { topic: string; seq: number; payload: unknown }[] = [];
  readonly byes: { code: string; message: string }[] = [];
  /** The WebSocket close code and reason, once the socket has closed. */
  readonly closes: { code: number; reason: string }[] = [];
  hello: TeamHelloFrame | undefined;

  private next = 1;
  private readonly waiting = new Map<number, Waiting>();
  private readonly listeners: (() => void)[] = [];

  constructor(private readonly ws: WebSocket) {
    ws.onclose = (event: CloseEvent) => {
      this.closes.push({ code: event.code, reason: event.reason });
      for (const listener of this.listeners.splice(0)) {
        listener();
      }
    };
    ws.onmessage = (message: MessageEvent) => {
      const frame = JSON.parse(String(message.data)) as Record<string, unknown>;
      if (frame["t"] === "hello") {
        this.hello = frame as unknown as TeamHelloFrame;
      } else if (frame["t"] === "event") {
        this.events.push(
          frame as unknown as { topic: string; seq: number; payload: unknown },
        );
      } else if (frame["t"] === "bye") {
        this.byes.push(frame as unknown as { code: string; message: string });
      } else if (typeof frame["id"] === "number") {
        this.waiting.get(frame["id"])?.resolve(frame as never);
        this.waiting.delete(frame["id"]);
      }
      for (const listener of this.listeners.splice(0)) {
        listener();
      }
    };
  }

  /** Ask, and hand back the whole answering frame, refusals included. */
  send(
    t: "call" | "subscribe" | "unsubscribe",
    extra: Record<string, unknown>,
  ): Promise<{ value?: unknown; code?: string; message?: string; seq?: number }> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.waiting.set(id, { resolve });
      this.ws.send(JSON.stringify({ t, id, ...extra }));
    });
  }

  /**
   * Ask, and hand back the answering frame.
   *
   * The message travels with the code, because a refusal's sentence is part of
   * what a client is given: two roads to the same rule that word it differently
   * are one server giving two answers.
   */
  call(
    method: string,
    params?: unknown,
  ): Promise<{ value?: unknown; code?: string; message?: string }> {
    return this.send("call", { method, ...(params === undefined ? {} : { params }) });
  }

  /** What a call answered, insisting it was not a refusal. */
  async value(method: string, params?: unknown): Promise<Record<string, unknown>> {
    const answer = await this.call(method, params);
    if (answer.code !== undefined) {
      throw new Error(`${method} was refused: ${answer.code}`);
    }
    return answer.value as Record<string, unknown>;
  }

  /**
   * Wait until something is true of what has arrived.
   *
   * A predicate rather than "one more frame", because an event can land before
   * the call that caused it has answered: a handler publishes and then returns,
   * so by the time a test has awaited the write, the frame it is waiting for is
   * often already in hand. Waiting for the next one after that waits forever.
   */
  async until(condition: () => boolean, within = 4000): Promise<void> {
    const started = Date.now();
    while (!condition()) {
      if (Date.now() - started > within) {
        throw new Error("what the test was waiting for never arrived");
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  send_raw(text: string): void {
    this.ws.send(text);
  }

  close(): void {
    this.ws.close();
  }
}

function open(url: string, token: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${token}` },
    } as unknown as string[]);
    const client = new Client(ws);
    ws.onerror = () => reject(new Error("the socket would not open"));
    const started = Date.now();
    const settle = (): void => {
      if (client.hello !== undefined) {
        resolve(client);
        return;
      }
      if (Date.now() - started > 4000) {
        reject(new Error("no hello frame arrived"));
        return;
      }
      setTimeout(settle, 5);
    };
    ws.onopen = () => settle();
  });
}

/** The status an upgrade was refused with, for the cases that never become a socket. */
function upgradeStatus(origin: string, path: string, token?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const call = httpRequest({
      host: origin.split(":")[0],
      port: Number(origin.split(":")[1]),
      path,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
    });
    call.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    call.on("upgrade", (_response, socket) => {
      socket.destroy();
      resolve(101);
    });
    call.on("error", reject);
    call.end();
  });
}

/* ----------------------------------------------------------------- tests */

describe("opening a session", () => {
  it("refuses one with no token, in HTTP rather than as a close code", async () => {
    const team = await harness();
    expect(await upgradeStatus(team.origin, TEAM_SOCKET_PATH)).toBe(401);
  });

  it("refuses one whose token this server did not sign", async () => {
    const team = await harness();
    expect(await upgradeStatus(team.origin, TEAM_SOCKET_PATH, "not.a.token")).toBe(401);
  });

  it("refuses one whose account has been disabled", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const token = team.tokenFor("ada");
    disableUser(team.database, "ada");
    expect(await upgradeStatus(team.origin, TEAM_SOCKET_PATH, token)).toBe(401);
  });

  it("refuses one whose token was minted for a repository's data connection", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const ada = requireUser(team.database, "ada");
    const repository = mintToken(ada, team.keys.signingKey, team.config, { purpose: "repository" }).token;
    const reader = mintToken(ada, team.keys.signingKey, team.config, { purpose: "reader" }).token;

    // Signed by this server and naming a live account, so nothing but what it
    // is for is wrong with it. It is handed to the version-control server's
    // data plane, and whoever reads it there must not get a session with it.
    expect(await upgradeStatus(team.origin, TEAM_SOCKET_PATH, repository)).toBe(401);
    // Nor whoever reads the one this server's own reader keeps on its disk.
    expect(await upgradeStatus(team.origin, TEAM_SOCKET_PATH, reader)).toBe(401);
    // The same account's sign-in token opens one, so it was the token.
    const client = await team.connect(team.tokenFor("ada"));
    expect(client.hello?.account.username).toBe("ada");
  });

  it("says who is calling, what it serves, and what it speaks", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));

    expect(client.hello?.protocol).toBe(2);
    expect(client.hello?.account.username).toBe("ada");
    expect(client.hello?.account.operator).toBe(false);
    expect(client.hello?.methods).toContain(TEAM_METHODS.projectsList);
    expect(client.hello?.methods).toContain(TEAM_METHODS.threadsCreate);
    // One vocabulary, the same list the discovery document carries: the socket
    // capabilities the method table implies and the sign-in the HTTP routes add.
    // No history here, because this harness has read no repositories. Announced
    // from what the build serves rather than written down beside it.
    expect([...(client.hello?.capabilities ?? [])].sort()).toEqual([
      "account-policy",
      "activity",
      "admin",
      "api-tokens",
      "approvals",
      "archive",
      "attachments",
      "builds",
      "chat",
      "clients",
      "comments",
      "digests",
      "glossary",
      "live",
      "locks",
      "milestones",
      "notifications",
      "oauth",
      "overlay",
      "password-sign-in",
      "push",
      "reactions",
      "reviews",
      "session",
      "shares",
      "storage",
      "studio-config",
      "templates",
      "todos",
      "two-factor",
      "voice",
      "watches",
      "webhooks",
    ]);
  });
});

describe("calling", () => {
  it("lists every project on this server, each with the remote to clone it from", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.projectsList);
    const projects = answer["projects"] as { name: string; remote: string }[];
    expect(projects.map((project) => project.name)).toEqual(["lighthouse"]);
    // The name is on the end of the remote, which is the thing a client cannot
    // clone without.
    expect(projects[0]?.remote.endsWith("/lighthouse")).toBe(true);
  });

  it("says so when it has no such method, rather than going quiet", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));
    expect((await client.call("projects.invent")).code).toBe("unknown-method");
  });

  it("refuses a project that is not on this server as not-found", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));
    expect((await client.call(TEAM_METHODS.projectsGet, { project: "nope" })).code).toBe(
      "not-found",
    );
  });

  it("hands one project what is in it, found by id or by name", async () => {
    let project = { id: "", name: "" };
    const team = await harness({
      // Standing in for the reader, which needs a running loreserver to say
      // either of these. What matters is the shape a read has landed in.
      readings: {
        get: (id: string) =>
          id === project.id
            ? {
                history: { revisions: 3 },
                file: {
                  readable: true,
                  title: "Lighthouse",
                  stageWidth: 1920,
                  stageHeight: 1080,
                  scenes: 4,
                  assets: 12,
                  assetBytes: 3400,
                },
              }
            : undefined,
      },
    });
    const maker = await account(team.database, "ada");
    project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: maker,
    });
    const client = await team.connect(team.tokenFor("ada"));

    const byId = await client.value(TEAM_METHODS.projectsGet, { project: project.id });
    expect((byId["project"] as { name: string }).name).toBe("lighthouse");
    // The whole file, matched field for field rather than in part: this is the
    // shape a client draws a project's front page from.
    expect(byId["file"]).toEqual({
      readable: true,
      title: "Lighthouse",
      stageWidth: 1920,
      stageHeight: 1080,
      scenes: 4,
      assets: 12,
      assetBytes: 3400,
    });
    // The name resolves the same project, because the remote address ends with
    // the name and that is what a client has after a clone.
    const byName = await client.value(TEAM_METHODS.projectsGet, { project: "lighthouse" });
    expect((byName["project"] as { id: string }).id).toBe(project.id);
  });

  it("degrades the file cleanly for a project it has not read, never a refusal", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.projectsGet, { project: project.id });
    // Absent-reading is `readable: false` with a sentence, rather than an error
    // the caller can do nothing about.
    expect((answer["file"] as { readable: boolean }).readable).toBe(false);
    expect((answer["file"] as { reason?: string }).reason).toBeTypeOf("string");
  });
});

describe("what a project row says about its repository", () => {
  /** What a repository that has been read says about itself. */
  const READ_HARBOUR = {
    revisions: 41,
    branch: "main",
    bytes: 8_388_608,
    lastAt: 1_700_000_000_000,
    lastBy: "ada",
    lastMessage: "the harbour scene, lit",
  };

  it("says nothing at all about one nobody has read yet", async () => {
    // The whole of the discipline in one assertion. A project cloned minutes ago
    // has no history to report, and a zeroed one would say nobody had ever
    // worked on it.
    const team = await harness({ readings: { get: () => undefined } });
    const ada = await account(team.database, "ada");
    createProject(team.database, {
      id: newProjectId(),
      name: "harbour",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.projectsList);
    const [project] = answer["projects"] as Record<string, unknown>[];

    expect(project).toBeDefined();
    expect(project).not.toHaveProperty("history");
  });

  it("carries what the repository last said, once it has been read", async () => {
    const id = newProjectId();
    const team = await harness({
      readings: {
        get: (projectId: string) =>
          projectId === id
            ? { history: READ_HARBOUR, file: { readable: true, title: "Harbour" } }
            : undefined,
      },
    });
    const ada = await account(team.database, "ada");
    createProject(team.database, { id, name: "harbour", description: "", createdBy: ada });
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.projectsList);

    expect(answer["projects"]).toMatchObject([{ name: "harbour", history: READ_HARBOUR }]);
  });
});

describe("what the list of projects is bounded by", () => {
  /** A project whose description is as long as the method will take one. */
  async function fill(count: number, description: string): Promise<Harness> {
    const team = await harness();
    const ada = await account(team.database, "ada");
    for (let index = 0; index < count; index += 1) {
      createProject(team.database, {
        id: newProjectId(),
        name: `project-${index}`,
        description,
        createdBy: ada,
      });
    }
    return team;
  }

  it("answers with as many projects as the bytes allow, and says how many there are", async () => {
    // Three hundred projects, each carrying a description of the size this
    // method accepts one. The rows are small in the ordinary case, which is why
    // nobody has minded, and "small in the ordinary case" is not a bound.
    const team = await fill(300, "d".repeat(4 * 1024));
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.projectsList);
    const projects = answer["projects"] as { name: string }[];

    expect(projects.length).toBeLessThan(300);
    expect(Buffer.byteLength(JSON.stringify(projects), "utf-8")).toBeLessThanOrEqual(
      PAGE_BYTES_LIMIT + 4 * 1024,
    );
    // The honest field, which is what a client gets in place of a cursor: a list
    // shorter than this was cut.
    expect(answer["total"]).toBe(300);
  });

  it("puts one project on the answer even where that project is larger than the budget", async () => {
    const team = await fill(1, "d".repeat(PAGE_BYTES_LIMIT * 2));
    const ada = await account(team.database, "grace");
    createProject(team.database, {
      id: newProjectId(),
      name: "zzz-small",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    // An answer that came back empty because one row was larger than the whole
    // budget would leave a reader with nothing and, with no cursor to move,
    // nothing to do about it.
    const answer = await client.value(TEAM_METHODS.projectsList);
    expect(answer["projects"]).toHaveLength(1);
    expect(answer["total"]).toBe(2);
  });
});

describe("the people on this server", () => {
  it("is every account, with the address a revision is signed with", async () => {
    const team = await harness();
    await account(team.database, "ada", {
      displayName: "Ada Lovelace",
      email: "ada@example.lan",
    });
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.membersList);

    // The address is on every revision this person authored, so within this
    // server it is not a secret - and a member list that could not be matched
    // against a history would not be much of a member list.
    expect(answer["members"]).toEqual([
      {
        username: "ada",
        displayName: "Ada Lovelace",
        email: "ada@example.lan",
        operator: false,
        disabled: false,
        serviceAccount: false,
        createdAt: expect.any(Number) as unknown as number,
      },
    ]);
  });

  it("lists somebody who has left, so their revisions still have a name on them", async () => {
    const team = await harness();
    await account(team.database, "ada");
    await account(team.database, "grace");
    disableUser(team.database, "grace");
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.membersList);
    const members = answer["members"] as { username: string; disabled: boolean }[];

    // Listed rather than dropped. Somebody who wrote half of a project's history
    // and then left is still the person that history names, and a list they had
    // fallen out of would leave those revisions signed by a stranger.
    expect(members.map((member) => member.username)).toEqual(["ada", "grace"]);
    expect(members[1]).toMatchObject({ username: "grace", disabled: true });
  });

  it("answers with as many accounts as the bytes allow, and says how many there are", async () => {
    const team = await harness();
    await account(team.database, "ada");
    // Sixty accounts whose display names are long enough that the answer is
    // bounded by its bytes rather than by the row ceiling above them. The names
    // go straight into the table, because a name this long is one stored before
    // this server bounded them - which is the case the byte ceiling still has
    // to answer, since nothing shortens a name that is already written.
    const displayName = "n".repeat(20 * 1024);
    for (let index = 0; index < 60; index += 1) {
      const username = `member-${String(index).padStart(2, "0")}`;
      await account(team.database, username);
      team.database
        .prepare("UPDATE users SET display_name = ? WHERE username = ?")
        .run(displayName, username);
    }
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.membersList);
    const members = answer["members"] as { username: string }[];

    expect(members.length).toBeLessThan(61);
    expect(Buffer.byteLength(JSON.stringify(members), "utf-8")).toBeLessThanOrEqual(
      PAGE_BYTES_LIMIT + 20 * 1024,
    );
    // In name order, so what a bounded answer left out is the tail rather than
    // an arbitrary handful.
    expect(members[0]?.username).toBe("ada");
    expect(answer["total"]).toBe(61);
  });

  it("keeps an operator's business out of it", async () => {
    const team = await harness();
    await account(team.database, "ada", { groups: [ADMIN_ROLE] });
    await account(team.database, "bob");
    revokeUserTokens(team.database, "bob");
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.membersList);
    const members = answer["members"] as Record<string, unknown>[];

    // `operator` is a label saying this account may administer the server, and it
    // is not a permission over any project. What the management plane keeps about
    // an account - when its tokens were last refused, what else it is in - is not
    // a name beside a piece of work.
    expect(members[0]?.["operator"]).toBe(true);
    expect(members[1]?.["operator"]).toBe(false);
    for (const member of members) {
      expect(member).not.toHaveProperty("tokensInvalidatedAt");
      expect(member).not.toHaveProperty("role");
      expect(member).not.toHaveProperty("id");
    }
  });
});

describe("a project's history over the socket", () => {
  /** A reader that has whole histories for some projects and none for others. */
  function pagedReader(
    pages: Record<string, { id: string; at?: number }[]>,
  ): Partial<TeamService> {
    return {
      readings: {
        get: () => undefined,
        revisions: (projectId, page) => {
          const whole = pages[projectId];
          if (whole === undefined) {
            return Promise.resolve(undefined);
          }
          const start =
            page.before === undefined
              ? 0
              : whole.findIndex((revision) => revision.id === page.before) + 1;
          const taken = whole.slice(start, start + page.limit);
          return Promise.resolve({
            revisions: taken,
            more: start + taken.length < whole.length,
          });
        },
      },
    };
  }

  it("pages the revisions, handing back a cursor while there is more", async () => {
    // The reader reads this map when it is asked, so it is filled in once the
    // project has an id rather than at harness time.
    const pages: Record<string, { id: string }[]> = {};
    const team = await harness(pagedReader(pages));
    const ada = await account(team.database, "ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    pages[project.id] = [{ id: "r3" }, { id: "r2" }, { id: "r1" }];
    const client = await team.connect(team.tokenFor("ada"));

    const first = await client.value(TEAM_METHODS.projectsHistory, {
      project: project.id,
      limit: 2,
    });
    expect((first["revisions"] as { id: string }[]).map((revision) => revision.id)).toEqual([
      "r3",
      "r2",
    ]);
    // A cursor because there is a page after this one, and it is the last id on
    // this page - a revision id, not a time-and-id pair.
    expect(first["cursor"]).toBe("r2");

    const second = await client.value(TEAM_METHODS.projectsHistory, {
      project: project.id,
      limit: 2,
      cursor: first["cursor"],
    });
    expect((second["revisions"] as { id: string }[]).map((revision) => revision.id)).toEqual([
      "r1",
    ]);
    // The end of the history carries no cursor.
    expect(second).not.toHaveProperty("cursor");
  });

  it("hands the reader a byte ceiling as well as a count", async () => {
    // The count on its own bounds nothing about how large this answer is: a
    // revision carries the message it was pushed with, which comes out of a
    // repository rather than out of a column this server bounds. So the method
    // names both ceilings and the reader stops at whichever comes first - and a
    // method that named only the count would leave the largest answer on this
    // server weighed by nobody.
    const asked: { limit: number; limitBytes: number }[] = [];
    const team = await harness({
      readings: {
        get: () => undefined,
        revisions: (_projectId, page) => {
          asked.push({ limit: page.limit, limitBytes: page.limitBytes });
          return Promise.resolve({ revisions: [], more: false });
        },
      },
    });
    const ada = await account(team.database, "ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    await client.value(TEAM_METHODS.projectsHistory, { project: project.id, limit: 7 });

    expect(asked).toEqual([{ limit: 7, limitBytes: PAGE_BYTES_LIMIT }]);
  });

  it("carries on from the last revision the reader put on a page it cut short", async () => {
    // A page the byte ceiling ended early is still a page, and the cursor is
    // the revision it really ended at rather than the one the count would have
    // reached. A cursor taken from what was asked for instead would skip
    // whatever the budget left off.
    const team = await harness({
      readings: {
        get: () => undefined,
        // Two of the twenty asked for, because the messages on them filled the
        // budget - which is what the reader does with a history of long ones.
        revisions: () => Promise.resolve({ revisions: [{ id: "r9" }, { id: "r8" }], more: true }),
      },
    });
    const ada = await account(team.database, "ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.projectsHistory, {
      project: project.id,
      limit: 20,
    });

    expect((answer["revisions"] as { id: string }[]).map((revision) => revision.id)).toEqual([
      "r9",
      "r8",
    ]);
    expect(answer["cursor"]).toBe("r8");
  });

  it("answers an empty page for a project it has no checkout of", async () => {
    const team = await harness(pagedReader({}));
    const ada = await account(team.database, "ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.projectsHistory, { project: project.id });
    // "Not read yet", which is a different thing from "no revisions": an empty
    // page and no cursor, never a refusal.
    expect(answer["revisions"]).toEqual([]);
    expect(answer).not.toHaveProperty("cursor");
  });

  it("answers an empty page on a build that reads no repositories", async () => {
    // No reader at all - the ordinary test harness. The method is there because
    // it is gated by `session`, and it says the honest thing rather than refusing.
    const team = await harness();
    const ada = await account(team.database, "ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.projectsHistory, { project: project.id });
    expect(answer["revisions"]).toEqual([]);
  });

  it("refuses a project that is not on this server as not-found", async () => {
    const team = await harness(pagedReader({}));
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));
    expect((await client.call(TEAM_METHODS.projectsHistory, { project: "nope" })).code).toBe(
      "not-found",
    );
  });

  it("reads through a reader that is a class, keeping its `this`", async () => {
    // The real reader is a class whose `revisions` finds its state on `this`, so
    // a handler that lifted the method off it and called it on its own would
    // throw where the server runs and pass on every object-literal stand-in. This
    // reader is a class for exactly that reason: it is the shape that catches it.
    const pages: Record<string, { id: string }[]> = {};
    class ClassReader {
      // The state lives on the instance, so `revisions` has to reach it through
      // `this` - which a method lifted off the object and called on its own no
      // longer has.
      readonly pages = pages;
      get(): undefined {
        return undefined;
      }
      revisions(
        projectId: string,
        page: { limit: number; before?: string },
      ): Promise<{ revisions: { id: string }[]; more: boolean } | undefined> {
        const whole = this.pages[projectId];
        if (whole === undefined) {
          return Promise.resolve(undefined);
        }
        const start =
          page.before === undefined
            ? 0
            : whole.findIndex((revision) => revision.id === page.before) + 1;
        const taken = whole.slice(start, start + page.limit);
        return Promise.resolve({ revisions: taken, more: start + taken.length < whole.length });
      }
    }
    const team = await harness({ readings: new ClassReader() });
    const ada = await account(team.database, "ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    pages[project.id] = [{ id: "r1" }];
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.value(TEAM_METHODS.projectsHistory, { project: project.id });
    expect((answer["revisions"] as { id: string }[]).map((revision) => revision.id)).toEqual([
      "r1",
    ]);
  });
});

/** gRPC's ALREADY_EXISTS, which loreserver refuses a taken name with. */
const GRPC_ALREADY_EXISTS = 6;

/**
 * A loreserver that holds repositories in a map, by id, and answers the two
 * calls making a project makes: whether one of an id is in its store, and a
 * create, which it refuses for a name it already holds in the words the real
 * one uses.
 */
async function loreserverHolding(held: ReadonlyMap<string, string> = new Map()): Promise<{ port: number; asked: string[] }> {
  const asked: string[] = [];
  const server = await GrpcServer.start({
    port: 0,
    methods: {
      [METHOD_REPOSITORY_GET]: (call) => {
        const query = decodeRepositoryGetRequest(call.message);
        const id = query?.kind === "id" ? query.id : "";
        asked.push(`get ${id}`);
        const name = held.get(id);
        if (name === undefined) {
          throw new GrpcStatusError(GRPC_NOT_FOUND, "Repository not found");
        }
        return encodeRepositoryResponse({
          id, name, description: "", defaultBranchId: newProjectId(), defaultBranchName: "main", creator: "somebody", created: 1, metadata: "",
        });
      },
      [METHOD_REPOSITORY_CREATE]: (call) => {
        const wanted = decodeRepositoryCreateRequest(call.message);
        asked.push(`create ${wanted.name}`);
        const holder = [...held].find(([, name]) => name === wanted.name)?.[0];
        if (holder !== undefined) {
          throw new GrpcStatusError(
            GRPC_ALREADY_EXISTS,
            `Repository ${wanted.name} already exist with id ${holder} which does not match ${wanted.id}`,
          );
        }
        return encodeRepositoryResponse({
          id: wanted.id, name: wanted.name, description: wanted.description, defaultBranchId: wanted.defaultBranchId,
          defaultBranchName: wanted.defaultBranchName, creator: "somebody", created: 1, metadata: "",
        });
      },
    },
  });
  openLoreservers.push(server);
  return { port: server.port, asked };
}

describe("making a project over the socket", () => {
  it("adopts a repository the author already has, and tells whoever holds the list", async () => {
    // Publishing, by somebody who is not an operator: the repository is on the
    // author's disk and loreserver's store has never heard of it. That is asked
    // (see "a project that was taken off the list" below), and nothing else is.
    const lore = await loreserverHolding();
    const team = await harness({ dataPort: lore.port });
    await account(team.database, "olga", { groups: [ADMIN_ROLE] });
    await account(team.database, "ada");
    const repositoryId = newProjectId();

    // Somebody else watching the list, on a connection that did not make the
    // write - the one thing a request-and-response API could never show.
    const watcher = await team.connect(team.tokenFor("ada"));
    await watcher.send("subscribe", { topic: TOPIC_PROJECTS });

    const maker = await team.connect(team.tokenFor("ada"));
    const answer = await maker.value(TEAM_METHODS.projectsCreate, {
      name: "driftwood",
      description: "eight months of it",
      repositoryId,
    });
    // Adopting asks loreserver for no repository: the one thing it was asked
    // is whether it already had this one.
    const project = answer["project"] as { id: string; name: string };
    expect(project).toMatchObject({ id: repositoryId, name: "driftwood" });
    expect(lore.asked).toEqual([`get ${repositoryId}`]);

    await watcher.until(() => watcher.events.length > 0);
    const event = watcher.events[0]?.payload as { kind: string; project: string };
    expect(event.kind).toBe("project-created");
    expect(event.project).toBe(repositoryId);
  });

  it("hands a repeated create back the same project, and announces nothing again", async () => {
    const lore = await loreserverHolding();
    const team = await harness({ dataPort: lore.port });
    await account(team.database, "olga", { groups: [ADMIN_ROLE] });
    await account(team.database, "ada");
    const repositoryId = newProjectId();

    const watcher = await team.connect(team.tokenFor("ada"));
    await watcher.send("subscribe", { topic: TOPIC_PROJECTS });

    const maker = await team.connect(team.tokenFor("ada"));
    const first = await maker.value(TEAM_METHODS.projectsCreate, {
      name: "driftwood",
      repositoryId,
      clientId: "make-once",
    });
    await watcher.until(() => watcher.events.length >= 1);

    // The same client id, replayed as after a dropped socket: the row it already
    // made, not a second project and not a name-taken refusal.
    const second = await maker.value(TEAM_METHODS.projectsCreate, {
      name: "driftwood",
      repositoryId,
      clientId: "make-once",
    });
    expect((second["project"] as { id: string }).id).toBe(
      (first["project"] as { id: string }).id,
    );
    expect(listProjects(team.database)).toHaveLength(1);
    // The event went out when the write really happened; a repeat announces
    // nothing, or every other client would redraw a list that did not move.
    expect(watcher.events).toHaveLength(1);
  });

  it("refuses a repository this server already holds as a conflict", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    const repositoryId = newProjectId();
    createProject(team.database, {
      id: repositoryId,
      name: "driftwood",
      description: "",
      createdBy: ada,
    });
    const maker = await team.connect(team.tokenFor("ada"));

    const answer = await maker.call(TEAM_METHODS.projectsCreate, {
      name: "driftwood-again",
      repositoryId,
    });
    expect(answer.code).toBe("conflict");
  });

  it("refuses something that is not a repository id as bad-params", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const maker = await team.connect(team.tokenFor("ada"));

    const answer = await maker.call(TEAM_METHODS.projectsCreate, {
      name: "driftwood",
      repositoryId: "not-a-repository-id",
    });
    expect(answer.code).toBe("bad-params");
  });

  it("refuses a name that is already taken as a conflict", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    createProject(team.database, {
      id: newProjectId(),
      name: "driftwood",
      description: "",
      createdBy: ada,
    });
    const maker = await team.connect(team.tokenFor("ada"));

    const answer = await maker.call(TEAM_METHODS.projectsCreate, {
      name: "driftwood",
      repositoryId: newProjectId(),
    });
    expect(answer.code).toBe("conflict");
  });

  it("does not hand a project that was taken off the list to whoever names its repository", async () => {
    // The row went and the repository stayed in loreserver's store, as
    // `projects.forget` leaves it. Its id used to be all it took to become its
    // owner: any account that may make projects, which by default is every one.
    const forgotten = newProjectId();
    const lore = await loreserverHolding(new Map([[forgotten, "harbour"]]));
    const team = await harness({ dataPort: lore.port });
    await account(team.database, "olga", { groups: [ADMIN_ROLE] });
    await account(team.database, "mallory");
    const mallory = await team.connect(team.tokenFor("mallory"));

    const answer = await mallory.call(TEAM_METHODS.projectsCreate, { name: "mine-now", repositoryId: forgotten });

    expect(answer.code).toBe("conflict");
    // Whose act it is, and nothing about the repository: not what it is called.
    expect(answer.message).toContain("operators");
    expect(answer.message).not.toContain("harbour");
    expect(listProjects(team.database)).toEqual([]);
    expect(team.database.prepare("SELECT COUNT(*) AS n FROM project_members").get()).toEqual({ n: 0 });

    // An operator brings it back, as before, and loreserver is not asked.
    const olga = await team.connect(team.tokenFor("olga"));
    const back = await olga.value(TEAM_METHODS.projectsCreate, { name: "harbour", repositoryId: forgotten });
    expect(back["project"]).toMatchObject({ id: forgotten, name: "harbour" });
    expect(lore.asked).toEqual([`get ${forgotten}`]);
  });

  it("does not adopt for anybody but an operator when loreserver cannot be asked", async () => {
    // Nothing answers on the harness's data port. An operator's adoption asks
    // nothing and goes through; anybody else's is refused rather than taken on
    // trust, because the question that went unanswered was whose repository it is.
    const { team, ada, bob } = await administered();

    const refused = await bob.call(TEAM_METHODS.projectsCreate, { name: "driftwood", repositoryId: newProjectId() });
    expect(refused.code).toBe("unavailable");
    expect(listProjects(team.database)).toEqual([]);

    const adopted = await ada.call(TEAM_METHODS.projectsCreate, { name: "driftwood", repositoryId: newProjectId() });
    expect(adopted.code).toBeUndefined();
  });

  it("names the repository holding a name to an operator, and to nobody else", async () => {
    // A plain create of a name loreserver still holds for a forgotten project.
    // The id is the handle on that project: recording it again and deleting it
    // are both an operator's, so only an operator is given it.
    const forgotten = newProjectId();
    const lore = await loreserverHolding(new Map([[forgotten, "harbour"]]));
    const { team, ada, bob } = await administered({ dataPort: lore.port });

    const toBob = await bob.call(TEAM_METHODS.projectsCreate, { name: "harbour" });
    expect(toBob.code).toBe("conflict");
    expect(toBob.message).not.toContain(forgotten);
    expect(toBob.message).toContain("operator");

    const toAda = await ada.call(TEAM_METHODS.projectsCreate, { name: "harbour" });
    expect(toAda.code).toBe("conflict");
    expect(toAda.message).toContain(forgotten);
    expect(listProjects(team.database)).toEqual([]);
  });

  it("rolls the row back when loreserver will not make the repository", async () => {
    // No repository id, so this is a create from nothing: it asks loreserver,
    // which nothing answers on the data port in these tests. The row must not
    // survive a create that could not be finished.
    const team = await harness();
    await account(team.database, "ada");
    const maker = await team.connect(team.tokenFor("ada"));

    const answer = await maker.call(TEAM_METHODS.projectsCreate, { name: "driftwood" });
    expect(answer.code).toBe("unavailable");
    expect(listProjects(team.database)).toEqual([]);
  });
});

describe("what a project's members see over the socket", () => {
  it("lists and opens only the projects the caller has a role in", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    const nora = await account(team.database, "nora");
    const rita = await account(team.database, "rita");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    removeProjectMember(team.database, project.id, nora);
    setProjectMember(team.database, { projectId: project.id, userId: rita, role: "reviewer" });

    const outsider = await team.connect(team.tokenFor("nora"));
    const listed = await outsider.value(TEAM_METHODS.projectsList);
    expect(listed["projects"]).toEqual([]);
    expect(listed["total"]).toBe(0);
    // Not there, rather than refused: "you may not" would say it exists.
    expect((await outsider.call(TEAM_METHODS.projectsGet, { project: project.id })).code).toBe("not-found");
    expect((await outsider.call(TEAM_METHODS.threadsList, { project: project.id })).code).toBe("not-found");
    expect((await outsider.send("subscribe", { topic: `project:${project.id}/threads` })).code).toBe("not-found");

    // A reviewer cannot open the repository, and sees the project here.
    const reviewer = await team.connect(team.tokenFor("rita"));
    const seen = (await reviewer.value(TEAM_METHODS.projectsList))["projects"] as { id: string }[];
    expect(seen.map((row) => row.id)).toEqual([project.id]);
  });

  it("lets only an owner take a project off the list", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    await account(team.database, "bob");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });

    const editor = await team.connect(team.tokenFor("bob"));
    expect((await editor.call(TEAM_METHODS.projectsForget, { project: project.id })).code).toBe("refused");
    expect(listProjects(team.database)).toHaveLength(1);

    const owner = await team.connect(team.tokenFor("ada"));
    expect(await owner.value(TEAM_METHODS.projectsForget, { project: project.id })).toEqual({});
    expect(listProjects(team.database)).toEqual([]);
  });

  it("lets only an owner delete a project for good, and only an operator a repository on no list", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    await account(team.database, "bob");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });

    const editor = await team.connect(team.tokenFor("bob"));
    expect((await editor.call(TEAM_METHODS.projectsDelete, { name: "lighthouse" })).code).toBe("refused");
    // A leftover has no owner, so an operator decides; bob is not one.
    expect((await editor.call(TEAM_METHODS.projectsDelete, { name: "harbour", repositoryId: newProjectId() })).code).toBe("refused");

    const owner = await team.connect(team.tokenFor("ada"));
    // The name is the confirmation, and has to be the project's own.
    expect((await owner.call(TEAM_METHODS.projectsDelete, { name: "Lighthouse" })).code).toBe("not-found");
    expect((await owner.call(TEAM_METHODS.projectsDelete, { name: "harbour", repositoryId: project.id })).code).toBe("bad-params");
    expect(listProjects(team.database)).toHaveLength(1);
  });
});

describe("naming a project one cannot see, to delete it or to record its repository", () => {
  it("is answered as naming nothing is, by id and by name", async () => {
    // projects.delete with a repository id answered three different things
    // about a project the caller has no role in - its name, given its id; that
    // its name is a project's; that the pair is one - and none of them was
    // what an id that names nothing answers. projects.create said of its id
    // that it was already a project.
    const team = await harness();
    const ada = await account(team.database, "ada");
    const noraId = await account(team.database, "nora");
    const project = createProject(team.database, { id: newProjectId(), name: "lighthouse", description: "", createdBy: ada });
    removeProjectMember(team.database, project.id, noraId);
    const nora = await team.connect(team.tokenFor("nora"));
    const nothing = newProjectId();

    // By name alone it was already so.
    expect((await nora.call(TEAM_METHODS.projectsDelete, { name: "lighthouse" })).code).toBe("not-found");

    const none = await nora.call(TEAM_METHODS.projectsDelete, { name: "anything", repositoryId: nothing });
    expect(none.code).toBe("refused");
    for (const params of [
      { name: "lighthouse", repositoryId: project.id },
      { name: "a-guess", repositoryId: project.id },
      { name: "lighthouse", repositoryId: nothing },
    ]) {
      const answer = await nora.call(TEAM_METHODS.projectsDelete, params);
      expect({ params, code: answer.code, message: answer.message }).toEqual({ params, code: none.code, message: none.message });
    }
    expect(listProjects(team.database)).toHaveLength(1);

    const taken = await nora.call(TEAM_METHODS.projectsCreate, { name: "mine", repositoryId: project.id });
    expect(taken.code).toBe("conflict");
    expect(taken.message).not.toContain(project.id);
    expect(taken.message).not.toContain("lighthouse");
    expect(taken.message).not.toContain("already a project");
    expect(listProjects(team.database)).toHaveLength(1);

    // Somebody in the project is still told what is in the way.
    const owner = await team.connect(team.tokenFor("ada"));
    expect((await owner.call(TEAM_METHODS.projectsDelete, { name: "harbour", repositoryId: project.id })).message).toContain("lighthouse");
    expect((await owner.call(TEAM_METHODS.projectsDelete, { name: "lighthouse", repositoryId: nothing })).code).toBe("conflict");
    expect((await owner.call(TEAM_METHODS.projectsCreate, { name: "again", repositoryId: project.id })).message).toContain("already a project");
  });
});

describe("changing who belongs to a project over the socket", () => {
  async function lighthouse() {
    const team = await harness();
    const ada = await account(team.database, "ada");
    const bob = await account(team.database, "bob");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    return { team, ada, bob, project };
  }

  it("lists the members and the caller's own role to any member", async () => {
    const { team, project } = await lighthouse();
    const editor = await team.connect(team.tokenFor("bob"));

    const listed = await editor.value(TEAM_METHODS.projectsMembersList, { project: project.id });
    const members = listed["members"] as { username: string; role: string }[];
    expect(members.map((member) => [member.username, member.role])).toEqual([
      ["ada", "owner"],
      ["bob", "editor"],
    ]);
    expect(listed["role"]).toBe("editor");
    expect(listed["total"]).toBe(2);

    // The project rows carry the caller's role too, so a client can leave out
    // what that role cannot do.
    const rows = (await editor.value(TEAM_METHODS.projectsList))["projects"] as { role?: string }[];
    expect(rows[0]?.role).toBe("editor");
  });

  it("lets an owner keep an editor to some areas, and keeps them out of the repository for it", async () => {
    const { team, project } = await lighthouse();
    const owner = await team.connect(team.tokenFor("ada"));

    const narrowed = await owner.value(TEAM_METHODS.projectsMembersSet, {
      project: project.id,
      username: "bob",
      role: "editor",
      areas: ["story", "localization"],
    });
    expect(narrowed["member"]).toMatchObject({ username: "bob", role: "editor", areas: ["story", "localization"] });
    expect(editableAreas(team.database, project.id, requireUser(team.database, "bob"))).toEqual(["story", "localization"]);
    expect(mayOpenRepository(team.database, project.id, requireUser(team.database, "bob"))).toBe(false);
    expect(repositoryRefusalOf(team.database, project.id, requireUser(team.database, "bob"))).toBe("areas");

    // Unknown areas are refused rather than dropped.
    const bad = await owner.call(TEAM_METHODS.projectsMembersSet, {
      project: project.id,
      username: "bob",
      role: "editor",
      areas: ["story", "music"],
    });
    expect(bad.code).toBe("bad-params");

    // Every area again is the same as no list at all.
    const widened = await owner.value(TEAM_METHODS.projectsMembersSet, {
      project: project.id,
      username: "bob",
      role: "editor",
      areas: [...TEAM_PROJECT_AREAS],
    });
    expect((widened["member"] as { areas?: unknown }).areas).toBeUndefined();
    expect(mayOpenRepository(team.database, project.id, requireUser(team.database, "bob"))).toBe(true);
  });

  it("lets an owner change a role, and refuses everybody else", async () => {
    const { team, project } = await lighthouse();
    await account(team.database, "rita");

    const editor = await team.connect(team.tokenFor("bob"));
    const refused = await editor.call(TEAM_METHODS.projectsMembersSet, {
      project: project.id,
      username: "rita",
      role: "viewer",
    });
    expect(refused.code).toBe("refused");

    const owner = await team.connect(team.tokenFor("ada"));
    const set = await owner.value(TEAM_METHODS.projectsMembersSet, {
      project: project.id,
      username: "rita",
      role: "reviewer",
    });
    expect(set["member"]).toMatchObject({ username: "rita", role: "reviewer", addedBy: "ada" });

    expect(
      (await owner.call(TEAM_METHODS.projectsMembersSet, { project: project.id, username: "rita", role: "admin" }))
        .code,
    ).toBe("bad-params");
    expect(
      (await owner.call(TEAM_METHODS.projectsMembersSet, { project: project.id, username: "nobody", role: "viewer" }))
        .code,
    ).toBe("not-found");
  });

  it("never leaves a project without an owner of its own", async () => {
    const { team, project } = await lighthouse();
    const owner = await team.connect(team.tokenFor("ada"));

    const demoted = await owner.call(TEAM_METHODS.projectsMembersSet, {
      project: project.id,
      username: "ada",
      role: "editor",
    });
    expect(demoted.code).toBe("refused");
    expect((await owner.call(TEAM_METHODS.projectsMembersRemove, { project: project.id, username: "ada" })).code).toBe(
      "refused",
    );

    // With a second owner, the first may step down.
    await owner.value(TEAM_METHODS.projectsMembersSet, { project: project.id, username: "bob", role: "owner" });
    const stepped = await owner.value(TEAM_METHODS.projectsMembersSet, {
      project: project.id,
      username: "ada",
      role: "editor",
    });
    expect(stepped["member"]).toMatchObject({ username: "ada", role: "editor" });
  });

  it("takes a removed member's project away at once, and tells only those it concerns", async () => {
    const { team, project } = await lighthouse();
    await account(team.database, "nora");
    removeProjectMember(team.database, project.id, (findUser(team.database, "nora") as { id: string }).id);

    const removed = await team.connect(team.tokenFor("bob"));
    await removed.send("subscribe", { topic: TOPIC_PROJECTS });
    await removed.send("subscribe", { topic: `project:${project.id}/threads` });
    const outsider = await team.connect(team.tokenFor("nora"));
    await outsider.send("subscribe", { topic: TOPIC_PROJECTS });
    const owner = await team.connect(team.tokenFor("ada"));
    await owner.send("subscribe", { topic: `project:${project.id}/members` });

    expect(await owner.value(TEAM_METHODS.projectsMembersRemove, { project: project.id, username: "bob" })).toEqual(
      {},
    );
    // Removing somebody who is not a member is the state asked for.
    expect(await owner.value(TEAM_METHODS.projectsMembersRemove, { project: project.id, username: "bob" })).toEqual(
      {},
    );

    await owner.until(() => owner.events.length > 0);
    expect(owner.events[0]?.payload).toEqual({ kind: "member-removed", username: "bob" });

    await removed.until(() => removed.events.length >= 2);
    const payloads = removed.events.map((event) => event.payload as { kind: string; topic?: string });
    expect(payloads).toContainEqual({ kind: "project-access-changed", project: project.id });
    expect(payloads).toContainEqual(
      expect.objectContaining({ kind: "subscription-withdrawn", topic: `project:${project.id}/threads` }),
    );
    expect((await removed.value(TEAM_METHODS.projectsList))["projects"]).toEqual([]);

    // The project being made and forgotten is told to its members, not to nora.
    await owner.value(TEAM_METHODS.projectsForget, { project: project.id });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(outsider.events).toEqual([]);
  });
});

describe("a thread outlives nobody's membership", () => {
  it("refuses a thread, by id, to an account taken out of its project, and writing to a viewer", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    const bob = await account(team.database, "bob");
    const vic = await account(team.database, "vic");
    const project = createProject(team.database, { id: newProjectId(), name: "lighthouse", description: "", createdBy: ada });
    setProjectMember(team.database, { projectId: project.id, userId: vic, role: "viewer" });

    const author = await team.connect(team.tokenFor("ada"));
    const opened = await author.value(TEAM_METHODS.threadsCreate, {
      project: project.id,
      anchor: { document: "story:main", element: "scene/row" },
      body: "first",
    });
    const threadId = (opened["thread"] as { id: string }).id;

    const viewer = await team.connect(team.tokenFor("vic"));
    expect((await viewer.call(TEAM_METHODS.threadsGet, { thread: threadId })).code).toBeUndefined();
    expect((await viewer.call(TEAM_METHODS.threadsReply, { thread: threadId, body: "hi" })).code).toBe("refused");

    removeProjectMember(team.database, project.id, bob);
    const outsider = await team.connect(team.tokenFor("bob"));
    expect((await outsider.call(TEAM_METHODS.threadsGet, { thread: threadId })).code).toBe("not-found");
    expect((await outsider.call(TEAM_METHODS.threadsReply, { thread: threadId, body: "still here" })).code).toBe("not-found");
    expect((await outsider.call(TEAM_METHODS.threadsResolve, { thread: threadId })).code).toBe("not-found");
  });
});

describe("the caller's own devices", () => {
  it("lists the devices signed in through the browser, and signs one out", async () => {
    const team = await harness();
    await account(team.database, "ada");
    await account(team.database, "bob");
    const verifier = "v".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const grantFor = (username: string): string => {
      const request = checkAuthorizeRequest(
        new URLSearchParams({
          client_id: "narraleaf-studio",
          redirect_uri: "http://127.0.0.1:5000/cb",
          response_type: "code",
          code_challenge: challenge,
          code_challenge_method: "S256",
          device_name: `${username}'s laptop`,
        }),
      ) as AuthorizeRequest;
      const code = new URL(approveAuthorization(team.database, requireUser(team.database, username), request)).searchParams.get("code") ?? "";
      const issued = redeemCode(team.database, { code, clientId: "narraleaf-studio", redirectUri: "http://127.0.0.1:5000/cb", verifier });
      if ("error" in issued) throw new Error(issued.description);
      return issued.grantId;
    };
    const mine = grantFor("ada");
    const theirs = grantFor("bob");

    const ada = await team.connect(team.tokenFor("ada"));
    const listed = (await ada.value(TEAM_METHODS.accountDevicesList))["devices"] as { id: string; name: string; client: string }[];
    expect(listed.map((device) => [device.name, device.client])).toEqual([["ada's laptop", "NarraLeaf Studio"]]);

    // Somebody else's device is not the caller's to sign out.
    await ada.value(TEAM_METHODS.accountDevicesRevoke, { device: theirs });
    expect(grantIsLive(team.database, theirs, requireUser(team.database, "bob").id)).toBe(true);

    await ada.value(TEAM_METHODS.accountDevicesRevoke, { device: mine });
    expect(grantIsLive(team.database, mine, requireUser(team.database, "ada").id)).toBe(false);
    expect((await ada.value(TEAM_METHODS.accountDevicesList))["devices"]).toEqual([]);
  });
});

describe("forgetting a project over the socket", () => {
  it("takes it off the list, and tells whoever is watching", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });

    const watcher = await team.connect(team.tokenFor("ada"));
    await watcher.send("subscribe", { topic: TOPIC_PROJECTS });

    const forgetter = await team.connect(team.tokenFor("ada"));
    // An object, not null: a method with nothing to report answers with {}.
    expect(await forgetter.value(TEAM_METHODS.projectsForget, { project: project.id })).toEqual({});
    // The row is gone, and a fresh read of the list over the socket no longer
    // shows it.
    expect(listProjects(team.database)).toEqual([]);
    const listed = (await forgetter.value(TEAM_METHODS.projectsList))["projects"] as unknown[];
    expect(listed).toEqual([]);

    await watcher.until(() => watcher.events.length > 0);
    const event = watcher.events[0]?.payload as { kind: string; project: string };
    expect(event.kind).toBe("project-forgotten");
    expect(event.project).toBe(project.id);
  });

  it("drops what the reader held about it, so a re-registration starts clean", async () => {
    const held: Record<string, boolean> = {};
    let project = { id: "" };
    const team = await harness({
      readings: {
        get: () => undefined,
        forget: (projectId: string) => {
          held[projectId] = true;
        },
      },
    });
    const ada = await account(team.database, "ada");
    project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    await client.value(TEAM_METHODS.projectsForget, { project: project.id });
    // The reading was told to forget the project too, keyed by the repository id
    // a re-registration would keep.
    expect(held[project.id]).toBe(true);
  });

  it("forgets by name as readily as by id", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });
    const client = await team.connect(team.tokenFor("ada"));

    expect(await client.value(TEAM_METHODS.projectsForget, { project: "lighthouse" })).toEqual({});
    expect(listProjects(team.database)).toEqual([]);
  });

  it("is idempotent: forgetting one that is already gone is an answer, not a refusal", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));

    // Nothing by that name was ever here. The state the caller wanted is the
    // state there is, so this is {} rather than not-found.
    const answer = await client.call(TEAM_METHODS.projectsForget, { project: "never-here" });
    expect(answer.code).toBeUndefined();
    expect(answer.value).toEqual({});
  });

  it("drops the reading through the reader this server actually runs", async () => {
    // Every other stand-in here is an object literal, whose `forget` is a
    // function that never wanted a `this`. The reader a running server is handed
    // is a class keeping two maps, so a handler that lifted the method off it and
    // called the copy would fail on every deployment while this file stayed
    // green. Nothing is cloned: what is asserted is that the call goes through
    // the real object and the row goes with it.
    const id = newProjectId();
    const team = await harness((of) => ({ readings: new ProjectReadings(of) }));
    const ada = await account(team.database, "ada");
    createProject(team.database, { id, name: "harbour", description: "", createdBy: ada });
    const client = await team.connect(team.tokenFor("ada"));

    const answer = await client.call(TEAM_METHODS.projectsForget, { project: id });

    expect(answer.code).toBeUndefined();
    expect(listProjects(team.database)).toEqual([]);
  });
});

describe("subscribing", () => {
  it("says where a topic stands, and refuses one nobody publishes", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));

    const good = await client.send("subscribe", { topic: TOPIC_PROJECTS });
    expect(good.seq).toBe(0);
    expect((await client.send("subscribe", { topic: "weather" })).code).toBe("not-found");
    // The people list is read on demand, not watched: `members` is not a topic,
    // so subscribing to it is refused rather than left waiting for an event
    // nobody publishes.
    expect((await client.send("subscribe", { topic: "members" })).code).toBe("not-found");
  });

  it("refuses a project topic for a project that is not here", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));
    expect((await client.send("subscribe", { topic: "project:nope" })).code).toBe("not-found");
  });

  it("carries what somebody else did to whoever asked to be told", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    await account(team.database, "bob");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });

    const watcher = await team.connect(team.tokenFor("bob"));
    await watcher.send("subscribe", { topic: projectThreadsTopic(project.id) });

    const writer = await team.connect(team.tokenFor("ada"));
    await writer.value(TEAM_METHODS.threadsCreate, {
      project: project.id,
      anchor: { document: "story/act-one.json", element: "row-14" },
      body: "this line lands flat",
    });

    await watcher.until(() => watcher.events.length > 0);
    expect(watcher.events).toHaveLength(1);
    expect(watcher.events[0]?.seq).toBe(1);
    const payload = watcher.events[0]?.payload as { kind: string; thread: { anchor: unknown } };
    expect(payload.kind).toBe("thread-created");
    // The anchor comes back exactly as it went in. This server stores those
    // strings and never reads them.
    expect(payload.thread.anchor).toEqual({
      document: "story/act-one.json",
      element: "row-14",
    });
  });

  it("does not carry it to a session that did not ask", async () => {
    const team = await harness();
    const ada = await account(team.database, "ada");
    await account(team.database, "bob");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: ada,
    });

    const quiet = await team.connect(team.tokenFor("bob"));
    const writer = await team.connect(team.tokenFor("ada"));
    await writer.value(TEAM_METHODS.threadsCreate, {
      project: project.id,
      anchor: { document: "story/act-one.json" },
      body: "nobody is listening",
    });

    expect(quiet.events).toEqual([]);
  });
});

describe("conversations", () => {
  async function withProject(): Promise<{
    team: Harness;
    project: string;
    ada: Client;
    bob: Client;
  }> {
    const team = await harness();
    const adaId = await account(team.database, "ada");
    await account(team.database, "bob");
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: adaId,
    });
    return {
      team,
      project: project.id,
      ada: await team.connect(team.tokenFor("ada")),
      bob: await team.connect(team.tokenFor("bob")),
    };
  }

  it("opens a thread, and lists it back with its opening comment", async () => {
    const { project, ada } = await withProject();
    await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json", element: "row-14", revision: "abc123" },
      body: "this line lands flat",
    });

    const listed = await ada.value(TEAM_METHODS.threadsList, { project });
    const threads = listed["threads"] as {
      status: string;
      comments: number;
      opening: { body: string };
      anchor: { revision?: string };
    }[];
    expect(threads).toHaveLength(1);
    expect(threads[0]?.status).toBe("open");
    expect(threads[0]?.comments).toBe(1);
    expect(threads[0]?.opening.body).toBe("this line lands flat");
    expect(threads[0]?.anchor.revision).toBe("abc123");
  });

  it("names whoever said it, rather than handing back an account id", async () => {
    const { project, ada } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: {},
      body: "about this project",
    });
    expect((opened["thread"] as { createdBy: string }).createdBy).toBe("ada");
    expect((opened["comment"] as { author: string }).author).toBe("ada");
  });

  it("takes a thread about the project itself, with nothing anchored", async () => {
    const { project, ada } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: {},
      body: "where should this go",
    });
    // Absent rather than a path standing in for one: a note about the project has no
    // document, and inventing one would put a string on screen nobody wrote.
    expect((opened["thread"] as { anchor: Record<string, unknown> }).anchor).toEqual({});

    const listed = await ada.value(TEAM_METHODS.threadsList, { project });
    expect((listed["threads"] as unknown[]).length).toBe(1);
  });

  it("narrows a list to one place inside a document", async () => {
    const { project, ada } = await withProject();
    for (const element of ["row-1", "row-2"]) {
      await ada.value(TEAM_METHODS.threadsCreate, {
        project,
        anchor: { document: "story/act-one.json", element },
        body: `about ${element}`,
      });
    }
    const listed = await ada.value(TEAM_METHODS.threadsList, {
      project,
      document: "story/act-one.json",
      element: "row-2",
    });
    expect((listed["threads"] as unknown[]).length).toBe(1);
  });

  it("makes one thread out of a write that was sent twice", async () => {
    const { project, ada } = await withProject();
    const params = {
      project,
      anchor: { document: "story/act-one.json", element: "row-14" },
      body: "said once",
      clientId: "aa11",
    };
    const first = await ada.value(TEAM_METHODS.threadsCreate, params);
    const again = await ada.value(TEAM_METHODS.threadsCreate, params);
    expect((again["thread"] as { id: string }).id).toBe((first["thread"] as { id: string }).id);

    const listed = await ada.value(TEAM_METHODS.threadsList, { project });
    expect((listed["threads"] as unknown[]).length).toBe(1);
  });

  it("keeps a reply's idempotency apart from a thread's opening comment", async () => {
    const { project, ada } = await withProject();
    // A created thread stores its opening comment under the client id the create
    // was given; a reply stores its comment under the client id the reply was
    // given. With the method in the idempotency key those live in separate
    // namespaces, so a reply whose client id coincides with a created thread's
    // adds its own comment rather than being handed that thread's opening one.
    const first = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "first thread",
      clientId: "shared",
    });
    const firstThread = (first["thread"] as { id: string }).id;
    const other = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-two.json" },
      body: "second thread",
    });
    const target = (other["thread"] as { id: string }).id;

    const replied = await ada.value(TEAM_METHODS.threadsReply, {
      thread: target,
      body: "a reply of its own",
      clientId: "shared:opening",
    });
    const comment = replied["comment"] as { thread: string; body: string };
    expect(comment.thread).toBe(target);
    expect(comment.thread).not.toBe(firstThread);
    expect(comment.body).toBe("a reply of its own");
  });

  it("publishes nothing when a resolve does not change the thread", async () => {
    const { project, ada, bob } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "opening",
    });
    const thread = (opened["thread"] as { id: string }).id;

    await bob.send("subscribe", { topic: projectThreadsTopic(project) });

    // The first resolve is a real change, and is announced.
    await ada.value(TEAM_METHODS.threadsResolve, { thread });
    await bob.until(() => bob.events.length > 0);
    expect(bob.events).toHaveLength(1);
    expect(firstEventKind(bob)).toBe("thread-updated");

    // Resolving an already-resolved thread moves nothing, so it announces
    // nothing: a client that redraws on every event must not be made to redraw
    // for a write that changed no state.
    await ada.value(TEAM_METHODS.threadsResolve, { thread });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bob.events).toHaveLength(1);
  });

  it("lets anybody reply and anybody resolve", async () => {
    const { project, ada, bob } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "opening",
    });
    const thread = (opened["thread"] as { id: string }).id;

    await bob.value(TEAM_METHODS.threadsReply, { thread, body: "agreed" });
    const resolved = await bob.value(TEAM_METHODS.threadsResolve, { thread });
    expect((resolved["thread"] as { status: string }).status).toBe("resolved");

    const whole = await ada.value(TEAM_METHODS.threadsGet, { thread });
    expect((whole["comments"] as unknown[]).length).toBe(2);
    // Nothing beyond this page, so nothing to carry on with.
    expect(whole["cursor"]).toBeUndefined();
  });

  it("hands back a page of a conversation, and a cursor for the rest of it", async () => {
    const { project, ada } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "first",
    });
    const thread = (opened["thread"] as { id: string }).id;
    for (const body of ["second", "third", "fourth"]) {
      await ada.value(TEAM_METHODS.threadsReply, { thread, body });
    }

    const bodiesOf = (answer: Record<string, unknown>): string[] =>
      (answer["comments"] as { body: string }[]).map((comment) => comment.body);

    const first = await ada.value(TEAM_METHODS.threadsGet, { thread, limit: 2 });
    expect(bodiesOf(first)).toEqual(["first", "second"]);
    expect(typeof first["cursor"]).toBe("string");
    // The count on the thread is the whole conversation, which is how a client
    // knows what it has two of.
    expect((first["thread"] as { comments: number }).comments).toBe(4);

    const rest = await ada.value(TEAM_METHODS.threadsGet, {
      thread,
      limit: 2,
      after: first["cursor"],
    });
    expect(bodiesOf(rest)).toEqual(["third", "fourth"]);
    expect(rest["cursor"]).toBeUndefined();
  });

  it("reads a conversation in the order it was said, not the order of its ids", async () => {
    const { project, ada, team } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "opening",
    });
    const thread = (opened["thread"] as { id: string }).id;

    // Every one of them at the moment the thread was opened, which is what a
    // run of replies actually looks like now that a write does not wait for a
    // disk: an insert is well under a tenth of a millisecond, so several land
    // in one. The ids are random, so a conversation tie-broken on them comes
    // back shuffled — a reply above the remark it answers.
    const now = (opened["comment"] as { createdAt: number }).createdAt;
    const author = requireUser(team.database, "ada").id;
    const said = ["first", "second", "third", "fourth", "fifth", "sixth"];
    for (const body of said) {
      addComment(team.database, { threadId: thread, authorId: author, body, now });
    }

    const answer = await ada.value(TEAM_METHODS.threadsGet, { thread, limit: 50 });
    expect((answer["comments"] as { body: string }[]).map((comment) => comment.body)).toEqual([
      "opening",
      ...said,
    ]);
  });

  it("pages a conversation written in one millisecond without repeating or skipping", async () => {
    const { project, ada, team } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "opening",
    });
    const thread = (opened["thread"] as { id: string }).id;
    const now = (opened["comment"] as { createdAt: number }).createdAt;
    const author = requireUser(team.database, "ada").id;
    const said = ["first", "second", "third", "fourth", "fifth", "sixth"];
    for (const body of said) {
      addComment(team.database, { threadId: thread, authorId: author, body, now });
    }

    // A cursor is only worth anything if it carries on from where the page
    // stopped, and what it has to name is whatever the order sorts by — a
    // moment shared by seven comments names none of them.
    const read: string[] = [];
    let after: unknown;
    for (let page = 0; page < 5; page += 1) {
      const answer = await ada.value(TEAM_METHODS.threadsGet, {
        thread,
        limit: 2,
        ...(after === undefined ? {} : { after }),
      });
      read.push(...(answer["comments"] as { body: string }[]).map((comment) => comment.body));
      after = answer["cursor"];
      if (after === undefined) {
        break;
      }
    }

    expect(read).toEqual(["opening", ...said]);
  });

  it("answers a thread longer than a page with a page of it", async () => {
    const { project, ada, team } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "opening",
    });
    const thread = (opened["thread"] as { id: string }).id;
    // Written straight into the store rather than over the socket: what is
    // being checked is the ceiling on the answer, and two hundred round trips
    // would be a slow way to say so.
    const author = requireUser(team.database, "ada").id;
    for (let index = 0; index < MAXIMUM_PAGE; index += 1) {
      addComment(team.database, {
        threadId: thread,
        authorId: author,
        body: `reply ${index}`,
        now: 1_700_000_000_000 + index,
      });
    }

    const answer = await ada.value(TEAM_METHODS.threadsGet, { thread, limit: MAXIMUM_PAGE + 50 });

    expect((answer["comments"] as unknown[]).length).toBe(MAXIMUM_PAGE);
    expect(typeof answer["cursor"]).toBe("string");
    expect((answer["thread"] as { comments: number }).comments).toBe(MAXIMUM_PAGE + 1);
  });

  it("ends a page of threads at the bytes on them rather than only at the count", async () => {
    const { project, ada, team } = await withProject();
    const author = requireUser(team.database, "ada").id;
    // The case the count ceiling alone does not bound: every thread opens with
    // a suggestion of the largest size this server stores, so two hundred of
    // them would be an answer of well over ten megabytes. Written straight into
    // the store, because what is being checked is the size of the answer rather
    // than the write path.
    const suggestion = "s".repeat(SUGGESTION_LIMIT);
    for (let index = 0; index < 17; index += 1) {
      createThread(team.database, {
        projectId: project,
        anchor: { document: "story/act-one.json" },
        kind: "suggestion",
        createdBy: author,
        body: "opening",
        suggestion,
        now: 1_700_000_000_000 + index,
      });
    }

    // Asked for every one of them by count, and answered with as many as the
    // bytes allow.
    const first = await ada.value(TEAM_METHODS.threadsList, { project, limit: MAXIMUM_PAGE });
    const page = first["threads"] as { id: string; opening: { suggestion?: string } }[];
    expect(page.length).toBeLessThan(17);
    expect(
      page.reduce((total, thread) => total + (thread.opening.suggestion?.length ?? 0), 0),
    ).toBeLessThanOrEqual(PAGE_BYTES_LIMIT);
    expect(typeof first["cursor"]).toBe("string");

    const rest = await ada.value(TEAM_METHODS.threadsList, {
      project,
      limit: MAXIMUM_PAGE,
      before: first["cursor"],
    });
    const tail = rest["threads"] as { id: string }[];
    expect(rest["cursor"]).toBeUndefined();
    // No thread is on both pages and none was skipped between them.
    expect(new Set([...page, ...tail].map((thread) => thread.id)).size).toBe(17);
  });

  it("puts one thread on a page even where that thread is larger than the budget", async () => {
    const { project, team } = await withProject();
    const author = requireUser(team.database, "ada").id;
    for (let index = 0; index < 2; index += 1) {
      createThread(team.database, {
        projectId: project,
        anchor: { document: "story/act-one.json" },
        kind: "comment",
        createdBy: author,
        body: "b".repeat(64),
        now: 1_700_000_000_000 + index,
      });
    }

    // Read with a budget smaller than one thread, which the field limits mean
    // the method itself cannot produce. A page that came back empty here would
    // be a cursor that never moved and a conversation nobody could ever read
    // past.
    const query = { projectId: project, limit: MAXIMUM_PAGE, limitBytes: 8 };
    const first = listThreads(team.database, query);
    expect(first.threads).toHaveLength(1);
    expect(first.cursor).toBeDefined();

    const rest = listThreads(team.database, { ...query, before: first.cursor as string });
    expect(rest.threads).toHaveLength(1);
    expect(rest.cursor).toBeUndefined();
  });

  it("ends a page of one thread's comments at the bytes on them", async () => {
    const { project, ada, team } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "opening",
    });
    const thread = (opened["thread"] as { id: string }).id;
    const author = requireUser(team.database, "ada").id;
    // Bodies at the size this server stores one, so that the count ceiling is
    // reached long after the byte one.
    const body = "r".repeat(COMMENT_BODY_LIMIT);
    for (let index = 0; index < MAXIMUM_PAGE; index += 1) {
      addComment(team.database, {
        threadId: thread,
        authorId: author,
        body,
        now: 1_700_000_000_000 + index,
      });
    }

    const answer = await ada.value(TEAM_METHODS.threadsGet, { thread, limit: MAXIMUM_PAGE });
    const comments = answer["comments"] as { id: string; body: string }[];
    expect(comments.length).toBeLessThan(MAXIMUM_PAGE);
    expect(comments.reduce((total, comment) => total + comment.body.length, 0)).toBeLessThanOrEqual(
      PAGE_BYTES_LIMIT,
    );
    expect(typeof answer["cursor"]).toBe("string");
    // The count on the thread is still the whole conversation, so a reader
    // knows what it holds a page of.
    expect((answer["thread"] as { comments: number }).comments).toBe(MAXIMUM_PAGE + 1);

    const rest = await ada.value(TEAM_METHODS.threadsGet, {
      thread,
      limit: MAXIMUM_PAGE,
      after: answer["cursor"],
    });
    const tail = rest["comments"] as { id: string }[];
    // Every comment is reachable by paging, and none is on two pages.
    expect(new Set([...comments, ...tail].map((comment) => comment.id)).size).toBe(
      comments.length + tail.length,
    );
  });

  it("puts one comment on a page even where that comment is larger than the budget", async () => {
    const { project, ada, team } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "opening",
    });
    const thread = (opened["thread"] as { id: string }).id;
    addComment(team.database, {
      threadId: thread,
      authorId: requireUser(team.database, "ada").id,
      body: "second",
      now: 1_700_000_000_001,
    });

    const query = { limit: MAXIMUM_PAGE, limitBytes: 2 };
    const first = threadComments(team.database, thread, query);
    expect(first.comments).toHaveLength(1);
    expect(first.cursor).toBeDefined();

    const rest = threadComments(team.database, thread, {
      ...query,
      after: first.cursor as string,
    });
    expect(rest.comments).toHaveLength(1);
    expect(rest.cursor).toBeUndefined();
  });

  it("refuses to let one person edit another's words", async () => {
    const { project, ada, bob } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "mine",
    });
    const comment = (opened["comment"] as { id: string }).id;

    const refusal = await bob.call(TEAM_METHODS.commentsEdit, { comment, body: "not mine" });
    expect(refusal.code).toBe("refused");
    const deletion = await bob.call(TEAM_METHODS.commentsDelete, { comment });
    expect(deletion.code).toBe("refused");
  });

  it("holds an edit to the role its author has now, and still lets them take their own words back", async () => {
    // Having written a comment as an editor was all an edit asked. Made a
    // viewer, who reads a project's conversations and does not write in them,
    // its author went on rewriting what they had said, and every rewrite was
    // announced to the project.
    const { project, ada, bob, team } = await withProject();
    const opened = await bob.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "as an editor",
    });
    const thread = (opened["thread"] as { id: string }).id;
    const comment = (opened["comment"] as { id: string }).id;
    const bobId = requireUser(team.database, "bob").id;

    setProjectMember(team.database, { projectId: project, userId: bobId, role: "viewer" });
    const edit = await bob.call(TEAM_METHODS.commentsEdit, { comment, body: "as a viewer" });
    expect(edit.code).toBe("refused");
    const kept = await ada.value(TEAM_METHODS.threadsGet, { thread });
    expect((kept["comments"] as { body: string }[])[0]?.body).toBe("as an editor");

    // Taking it back is not writing in the conversation: a viewer may.
    expect((await bob.call(TEAM_METHODS.commentsDelete, { comment })).code).toBeUndefined();
    const after = await ada.value(TEAM_METHODS.threadsGet, { thread });
    expect((after["comments"] as { body: string; deletedAt?: number }[])[0]).toMatchObject({ body: "" });

    // Out of the project altogether, the comment is not there for them at all.
    const second = await ada.value(TEAM_METHODS.threadsReply, { thread, body: "still here" });
    void second;
    removeProjectMember(team.database, project, bobId);
    expect((await bob.call(TEAM_METHODS.commentsDelete, { comment })).code).toBe("not-found");
    expect((await bob.call(TEAM_METHODS.commentsEdit, { comment, body: "from outside" })).code).toBe("not-found");
  });

  it("keeps a withdrawn comment in its place, without its body", async () => {
    const { project, ada } = await withProject();
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "opening",
    });
    const thread = (opened["thread"] as { id: string }).id;
    await ada.value(TEAM_METHODS.threadsReply, { thread, body: "second thoughts" });
    const reply = await ada.value(TEAM_METHODS.threadsGet, { thread });
    const second = (reply["comments"] as { id: string }[])[1];

    await ada.value(TEAM_METHODS.commentsDelete, { comment: second?.id });

    const after = await ada.value(TEAM_METHODS.threadsGet, { thread });
    const comments = after["comments"] as { body: string; deletedAt?: number }[];
    expect(comments).toHaveLength(2);
    expect(comments[1]?.body).toBe("");
    expect(comments[1]?.deletedAt).toBeGreaterThan(0);
  });

  it("insists a suggestion carries what it suggests", async () => {
    const { project, ada } = await withProject();
    const refusal = await ada.call(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      kind: "suggestion",
      body: "try this instead",
    });
    expect(refusal.code).toBe("bad-params");
  });

  it("hands a suggestion back exactly as it arrived, having read none of it", async () => {
    const { project, ada } = await withProject();
    const proposal = JSON.stringify({ text: "The lighthouse went dark.", speaker: "narrator" });
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json", element: "row-14" },
      kind: "suggestion",
      body: "try this instead",
      suggestion: proposal,
    });
    expect((opened["comment"] as { suggestion: string }).suggestion).toBe(proposal);
    expect((opened["thread"] as { kind: string }).kind).toBe("suggestion");
  });

  it("takes a project's conversations off with the project", async () => {
    const { team, project, ada } = await withProject();
    await ada.value(TEAM_METHODS.threadsCreate, {
      project,
      anchor: { document: "story/act-one.json" },
      body: "opening",
    });

    forgetProject(team.database, project);

    const rows = team.database
      .prepare("SELECT COUNT(*) AS total FROM threads WHERE project_id = ?")
      .get(project) as { total: number };
    expect(rows.total).toBe(0);
    const orphans = team.database
      .prepare("SELECT COUNT(*) AS total FROM comments")
      .get() as { total: number };
    expect(orphans.total).toBe(0);
  });
});

describe("what a session refuses to carry on with", () => {
  it("ends on a frame that is not JSON", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));
    client.send_raw("not json");
    await client.until(() => client.byes.length > 0);
    expect(client.byes[0]?.code).toBe("bad-params");
  });

  it("ends on a frame of a kind it does not speak", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));
    client.send_raw(JSON.stringify({ t: "shout", id: 1 }));
    await client.until(() => client.byes.length > 0);
    expect(client.byes[0]?.code).toBe("bad-params");
  });
});

describe("the code a session closes with says why", () => {
  it("closes 1002 on a frame the protocol does not allow", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));
    // A well-formed WebSocket message carrying a frame this protocol has no kind
    // for. The close code is what tells a client author their frame was wrong,
    // rather than reading as a clean goodbye.
    client.send_raw(JSON.stringify({ t: "shout", id: 1 }));
    await client.until(() => client.closes.length > 0);
    expect(client.closes[0]?.code).toBe(1002);
  });

  it("closes 1002 on a frame that is not JSON", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));
    client.send_raw("not json at all");
    await client.until(() => client.closes.length > 0);
    expect(client.closes[0]?.code).toBe(1002);
  });
});

describe("what an answer with nothing to report carries", () => {
  it("is an empty object, so every result.value is an object rather than null", async () => {
    const team = await harness();
    await account(team.database, "ada");
    const client = await team.connect(team.tokenFor("ada"));

    // A method whose whole result is that it worked, answered whether or not
    // there was anything to withdraw.
    const withdrawn = await client.call(TEAM_METHODS.clientsWithdraw, { project: "whatever" });
    expect(withdrawn.code).toBeUndefined();
    expect(withdrawn.value).toEqual({});

    // The unsubscribe acknowledgement, which is not a method but answers the
    // same way. Dropping a topic that was never held is a success.
    const dropped = await client.send("unsubscribe", { topic: TOPIC_PROJECTS });
    expect(dropped.value).toEqual({});
  });
});

/* ------------------------------------------- instances, rooms and overlay */

/**
 * A project with two connected sessions, and nothing announced on either.
 *
 * Announcing is deliberately left to each test: what an installation says about
 * itself is half of what these methods are, and a helper that did it would hide
 * the one refusal that matters - a call about a machine, from a session that
 * never said which machine it is.
 */
async function withTwo(extra: Partial<TeamService> = {}): Promise<{
  team: Harness;
  project: string;
  ada: Client;
  bob: Client;
}> {
  const team = await harness(extra);
  const adaId = await account(team.database, "ada");
  await account(team.database, "bob");
  const project = createProject(team.database, {
    id: newProjectId(),
    name: "lighthouse",
    description: "",
    createdBy: adaId,
  });
  return {
    team,
    project: project.id,
    ada: await team.connect(team.tokenFor("ada")),
    bob: await team.connect(team.tokenFor("bob")),
  };
}

/** What a client says about itself, with only the interesting field varying. */
function announcement(instance: string, project?: string): Record<string, unknown> {
  return {
    instance,
    label: instance === "nomen" ? "Nomen" : "the studio iMac",
    agent: "NarraLeaf Studio 0.0.0-test",
    ...(project === undefined ? {} : { project }),
  };
}

describe("which installation is on the other end", () => {
  it("is nobody until a session says so", async () => {
    const { ada, project } = await withTwo();
    const listed = await ada.value(TEAM_METHODS.clientsList, { project });
    expect(listed["clients"]).toEqual([]);
  });

  it("is the id the client chose, not one this server made up", async () => {
    const { ada, project } = await withTwo();
    const said = await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    expect((said["client"] as { id: string }).id).toBe("nomen");
    expect((said["client"] as { account: string }).account).toBe("ada");
  });

  it("lists two machines of one project, and narrows to a project", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));

    const here = (await ada.value(TEAM_METHODS.clientsList, { project }))["clients"] as {
      id: string;
    }[];
    expect(here.map((each) => each.id).sort()).toEqual(["imac", "nomen"]);

    const elsewhere = (await ada.value(TEAM_METHODS.clientsList, { project: newProjectId() }))[
      "clients"
    ] as unknown[];
    expect(elsewhere).toEqual([]);
  });

  it("carries one entry per window of a machine that has two projects open", async () => {
    const { ada, team, project } = await withTwo();
    const second = createProject(team.database, {
      id: newProjectId(),
      name: "driftwood",
      description: "",
      createdBy: requireUser(team.database, "ada").id,
    });
    // What Studio composes: one installation, a window per project, and an
    // instance id made of both - all of it down one socket, because Studio holds
    // one per server rather than one per window.
    const window = (id: string): Record<string, unknown> => ({
      instance: `nomen.${id}`,
      label: "Nomen",
      agent: "NarraLeaf Studio 0.0.0-test",
      project: id,
    });
    await ada.value(TEAM_METHODS.clientsAnnounce, window(project));
    await ada.value(TEAM_METHODS.clientsAnnounce, window(second.id));

    const on = async (id: string): Promise<number> =>
      ((await ada.value(TEAM_METHODS.clientsList, { project: id }))["clients"] as unknown[]).length;
    expect(await on(project)).toBe(1);
    expect(await on(second.id)).toBe(1);
    // Neither overwrote the other, which is what a model of one instance per
    // connection would have done.
    expect(((await ada.value(TEAM_METHODS.clientsList, {}))["clients"] as unknown[]).length).toBe(2);

    // And a room opened from one window belongs to that window rather than to
    // the machine: the instance is resolved by the project the call is about.
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    expect((opened["session"] as { openedByInstance: string }).openedByInstance).toBe(
      `nomen.${project}`,
    );
  });

  it("tells a project's watchers when a machine arrives", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.send("subscribe", { topic: projectClientsTopic(project) });

    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));

    await ada.until(() => ada.events.length > 0);
    expect(ada.events[0]?.topic).toBe(projectClientsTopic(project));
    expect(firstEventKind(ada)).toBe("client-here");
  });

  it("moves a machine that opened a different project, saying so on both", async () => {
    const { ada, bob, team, project } = await withTwo();
    const second = createProject(team.database, {
      id: newProjectId(),
      name: "driftwood",
      description: "",
      createdBy: requireUser(team.database, "ada").id,
    });
    await ada.send("subscribe", { topic: projectClientsTopic(project) });
    await ada.send("subscribe", { topic: projectClientsTopic(second.id) });

    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", second.id));

    await ada.until(() => ada.events.length >= 3);
    const kinds = ada.events.map((each) => ({
      topic: each.topic,
      kind: (each.payload as { kind: string }).kind,
    }));
    expect(kinds).toContainEqual({ topic: projectClientsTopic(project), kind: "client-gone" });
    expect(kinds).toContainEqual({ topic: projectClientsTopic(second.id), kind: "client-here" });
    expect(
      ((await ada.value(TEAM_METHODS.clientsList, { project }))["clients"] as unknown[]).length,
    ).toBe(0);
  });

  it("forgets a machine whose socket closed, without being told goodbye", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.send("subscribe", { topic: projectClientsTopic(project) });
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    await ada.until(() => ada.events.length > 0);

    bob.close();

    await ada.until(() =>
      ada.events.some((each) => (each.payload as { kind: string }).kind === "client-gone"),
    );
    const left = (await ada.value(TEAM_METHODS.clientsList, { project }))["clients"] as unknown[];
    expect(left).toEqual([]);
  });

  it("takes a window's presence back when it closes, without the socket closing", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.send("subscribe", { topic: projectClientsTopic(project) });
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    await ada.until(() => ada.events.length > 0);

    await bob.value(TEAM_METHODS.clientsWithdraw, { project });

    expect((await ada.value(TEAM_METHODS.clientsList, { project }))["clients"]).toEqual([]);
    expect(
      ada.events.some((each) => (each.payload as { kind: string }).kind === "client-gone"),
    ).toBe(true);
    // The session is still perfectly good: what closed was a window.
    expect((await bob.call(TEAM_METHODS.clientsList, { project })).code).toBeUndefined();
  });

  it("says nothing went wrong withdrawing a project nothing was announced about", async () => {
    const { ada, project } = await withTwo();
    expect((await ada.call(TEAM_METHODS.clientsWithdraw, { project })).code).toBeUndefined();
  });

  it("refuses an announcement about a project this server has not got", async () => {
    const { ada } = await withTwo();
    const refusal = await ada.call(
      TEAM_METHODS.clientsAnnounce,
      announcement("nomen", newProjectId()),
    );
    expect(refusal.code).toBe("not-found");
  });

  it("stays with the account that announced it, over a reconnect and against anybody else", async () => {
    const { ada, bob, team, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));

    // The case the rule exists for: one installation, a new socket, the same
    // id. It moves to the new connection and it is still ada's.
    const reconnected = await team.connect(team.tokenFor("ada"));
    const moved = await reconnected.value(
      TEAM_METHODS.clientsAnnounce,
      announcement("nomen", project),
    );
    expect((moved["client"] as { account: string }).account).toBe("ada");

    // And bob may not have it, whatever he knows about it.
    const refusal = await bob.call(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    expect(refusal.code).toBe("conflict");
    const here = (await ada.value(TEAM_METHODS.clientsList, { project }))["clients"] as {
      id: string;
      account: string;
    }[];
    expect(here).toEqual([expect.objectContaining({ id: "nomen", account: "ada" })]);
  });

  it("is what a room is controlled by, so taking one would be taking the rooms it opened", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
    });
    const session = (opened["session"] as { id: string }).id;

    // A room's opener is an instance id rather than an account, so an id that
    // could change hands would be a room that could. Bob cannot announce ada's,
    // and under his own he is a passer-by.
    expect(
      (await bob.call(TEAM_METHODS.clientsAnnounce, announcement("nomen", project))).code,
    ).toBe("conflict");
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    expect((await bob.call(TEAM_METHODS.liveClose, { session })).code).toBe("refused");
  });
});

describe("a live session", () => {
  it("cannot be opened by a session that never said what it is", async () => {
    const { ada, project } = await withTwo();
    const refusal = await ada.call(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    expect(refusal.code).toBe("refused");
  });

  it("cannot be opened without the revision its members are to start from", async () => {
    const { ada, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));

    const refusal = await ada.call(TEAM_METHODS.liveOpen, { project });

    // Bad parameters rather than a refusal: the caller may open a room here, it
    // simply did not say where everybody is starting from, and a room whose
    // members cannot tell whether their documents agree is not one.
    expect(refusal.code).toBe("bad-params");
  });

  it("cannot be opened without saying which document it is about", async () => {
    const { ada, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));

    const refusal = await ada.call(TEAM_METHODS.liveOpen, { project, revision: "rev-1" });

    // The second half of the same rule the revision is subject to, and not a
    // repetition of it: the revision says which text everybody began from, this
    // says which document of it they are editing. A room carrying only the
    // first leaves a joiner to guess, and the only thing it can guess is a
    // document it already has - which shuts out the person for whom joining is
    // how they get the project at all.
    expect(refusal.code).toBe("bad-params");
  });

  it("carries the document it is about to everyone who asks", async () => {
    const { ada, bob, project } = await withTwo();
    await bob.send("subscribe", { topic: projectLiveTopic(project) });
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));

    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-éé",
    });
    // Carried whole and unparsed, as every anchor on this server is: the string
    // is Studio's, and this test is here to say that nothing looks inside it.
    expect((opened["session"] as { story: string }).story).toBe("story-éé");

    const listed = (await bob.value(TEAM_METHODS.liveList, { project }))["sessions"] as {
      story: string;
    }[];
    expect(listed.map((each) => each.story)).toEqual(["story-éé"]);

    await bob.until(() => bob.events.length > 0);
    const announced = bob.events[0]?.payload as { session: { story: string } };
    expect(announced.session.story).toBe("story-éé");
  });

  it("carries the revision it started from to everyone who asks", async () => {
    const { ada, bob, project } = await withTwo();
    await bob.send("subscribe", { topic: projectLiveTopic(project) });
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));

    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-7", story: "story-1" });
    expect((opened["session"] as { revision: string }).revision).toBe("rev-7");

    // The same string on the list a client reads to find a room to join, and on
    // the event a client hears instead of reading the list.
    const listed = (await bob.value(TEAM_METHODS.liveList, { project }))["sessions"] as {
      revision: string;
    }[];
    expect(listed.map((each) => each.revision)).toEqual(["rev-7"]);

    await bob.until(() => bob.events.length > 0);
    const announced = bob.events[0]?.payload as {
      kind: string;
      session: { revision: string };
    };
    expect(announced.kind).toBe("live-opened");
    expect(announced.session.revision).toBe("rev-7");
  });

  it("has its opener in it already, because the last one out closes it", async () => {
    const { ada, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));

    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
      title: "act one",
    });
    const session = opened["session"] as {
      id: string;
      title: string;
      members: { instance: string }[];
    };
    expect(session.title).toBe("act one");
    expect(session.members.map((each) => each.instance)).toEqual(["nomen"]);
  });

  it("mints four digits for every room, and answers them only to whoever opened it", async () => {
    const { ada, bob, project } = await withTwo();
    await bob.send("subscribe", { topic: projectLiveTopic(project) });
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));

    // Minted for every room and not only the ones that need it: the rule can be
    // changed while the room runs, and a code minted at that moment would be a
    // different code every time somebody flipped the switch.
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    expect(opened["code"]).toMatch(/^\d{4}$/);

    // ⚠ And nowhere else. The room record goes out on the project's topic to
    // everybody watching the project, so a code on it is a code that has said
    // nothing.
    expect(JSON.stringify(opened["session"])).not.toContain(opened["code"] as string);
    await bob.until(() => bob.events.length > 0);
    expect(JSON.stringify(bob.events[0]?.payload)).not.toContain(opened["code"] as string);
  });

  it("keeps a room joined by its code out of everybody else's list", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));

    await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
      rule: "code",
    });

    // Not discoverable is a fact about this server's answer, not about what a
    // client chooses to draw.
    expect((await bob.value(TEAM_METHODS.liveList, { project }))["sessions"]).toEqual([]);
    // And still there for the window that is in it, which is how a reload finds
    // the room it never left.
    const mine = (await ada.value(TEAM_METHODS.liveList, { project }))["sessions"] as {
      rule: string;
    }[];
    expect(mine.map((each) => each.rule)).toEqual(["code"]);
  });

  it("refuses a code room to somebody who has its id but not its digits", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
      rule: "code",
    });
    const id = (opened["session"] as { id: string }).id;

    // Being kept off the list is what stops the room being stumbled upon; this is
    // what stops an id being enough, and without it the rule would be a rule about
    // listings rather than about joining.
    expect((await bob.call(TEAM_METHODS.liveJoin, { session: id })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.liveJoin, { session: id, code: "0000" })).code)
      .not.toBe(undefined);

    const joined = await bob.value(TEAM_METHODS.liveJoin, { code: opened["code"] });
    expect((joined["session"] as { id: string }).id).toBe(id);
  });

  it("tells a machine with no project which project a code names", async () => {
    // ⚠ The case the whole idea is for, and the one every other live method
    // cannot serve: somebody was read four digits and has never had this project.
    // Measured before this existed - `live.join` answered "this session has not
    // said which installation has that project open", which is a true sentence
    // about a step they could not take, because the step needs a project id they
    // had no way to learn.
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
      rule: "code",
    });

    // bob announces nothing, and still gets an answer.
    const found = await bob.value(TEAM_METHODS.liveByCode, { code: opened["code"] });
    const session = found["session"] as { id: string; project: string; revision: string; story: string };
    expect(session.project).toBe(project);
    expect(session.revision).toBe("rev-1");
    expect(session.story).toBe("story-1");
    // And nothing it did not have to give away: no field of the record is the
    // digits. Field by field rather than against the whole serialisation, which
    // was measured failing on a run that had nothing wrong with it: four decimal
    // digits turn up inside a random project id about once in two thousand runs,
    // and a test that fails at random is a test nobody can read a failure from.
    expect(Object.values(found["session"] as Record<string, unknown>)).not.toContain(
      opened["code"],
    );

    // With the project known, the ordinary steps work: say which installation has
    // it, then join by the code.
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const joined = await bob.value(TEAM_METHODS.liveJoin, { code: opened["code"] });
    expect((joined["session"] as { id: string }).id).toBe(session.id);
  });

  it("says nothing about a code nobody is using, however it is asked", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1", rule: "code" });

    expect((await bob.call(TEAM_METHODS.liveByCode, { code: "0000" })).code).toBe("not-found");
  });

  it("answers a wrong code the way it answers a code nobody is using", async () => {
    // Telling the two apart would turn ten thousand guesses into a map of which
    // rooms exist, which is the one thing the shortness of a code would then cost.
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
      rule: "code",
    });
    const wrong = String((Number(opened["code"]) + 1) % 10_000).padStart(4, "0");

    expect((await bob.call(TEAM_METHODS.liveJoin, { code: wrong })).code).toBe("not-found");
    expect((await bob.call(TEAM_METHODS.liveJoin, { code: "9999" })).code).toBe("not-found");
  });

  it("changes how a running room is joined without changing its code", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const id = (opened["session"] as { id: string }).id;

    expect(await ada.value(TEAM_METHODS.liveRule, { session: id, rule: "code" })).toEqual({ rule: "code" });
    expect((await bob.value(TEAM_METHODS.liveList, { project }))["sessions"]).toEqual([]);

    // One room, one code: a host who flips the switch and flips it back has not
    // invalidated what they read out to somebody a minute ago.
    await ada.value(TEAM_METHODS.liveRule, { session: id, rule: "open" });
    await ada.value(TEAM_METHODS.liveRule, { session: id, rule: "code" });
    const joined = await bob.value(TEAM_METHODS.liveJoin, { code: opened["code"] });
    expect((joined["session"] as { id: string }).id).toBe(id);
  });

  it("lets nobody but the opener say how a room is joined", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const id = (opened["session"] as { id: string }).id;
    await bob.value(TEAM_METHODS.liveJoin, { session: id });

    // A member, and still not the author. The same answer closing somebody else's
    // room gets, and the same reason: the room belongs to whoever opened it.
    expect((await bob.call(TEAM_METHODS.liveRule, { session: id, rule: "code" })).code).toBe("refused");
    expect((await ada.call(TEAM_METHODS.liveRule, { session: id, rule: "sideways" })).code)
      .toBe("bad-params");
  });

  it("keeps a room that is joined by asking out of nobody's list, and out of the room", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
      rule: "request",
    });
    const id = (opened["session"] as { id: string }).id;

    // Listed, unlike a code room: being found is not the question this rule asks.
    const listed = (await bob.value(TEAM_METHODS.liveList, { project }))["sessions"] as { id: string }[];
    expect(listed.map((each) => each.id)).toEqual([id]);
    // And still not walk-in-able, or the rule would be a decoration on a room
    // anybody could join by pressing the same button.
    expect((await bob.call(TEAM_METHODS.liveJoin, { session: id })).code).toBe("refused");
  });

  it("carries a request to whoever opened the room, and the answer back", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.send("subscribe", { topic: projectLiveTopic(project) });
    await bob.send("subscribe", { topic: projectLiveTopic(project) });
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
      rule: "request",
    });
    const id = (opened["session"] as { id: string }).id;
    ada.events.length = 0;

    await bob.value(TEAM_METHODS.liveRequestJoin, { session: id });

    await ada.until(() => ada.events.some((each) =>
      (each.payload as { kind: string }).kind === "live-requested"));
    const asked = ada.events.find((each) =>
      (each.payload as { kind: string }).kind === "live-requested")?.payload as {
        session: string;
        member: { instance: string; account: string };
      };
    expect(asked.session).toBe(id);
    // A person, not an id: what the host is about to decide about is somebody.
    expect(asked.member).toMatchObject({ instance: "imac", account: "bob" });

    bob.events.length = 0;
    await ada.value(TEAM_METHODS.liveAnswerJoin, { session: id, instance: "imac", admit: true });

    // Yes has no event of its own: being let in is a change to the roster, and a
    // change to the roster is already announced.
    await bob.until(() => bob.events.some((each) =>
      (each.payload as { kind: string }).kind === "live-changed"));
    const changed = bob.events.find((each) =>
      (each.payload as { kind: string }).kind === "live-changed")?.payload as {
        session: { members: { instance: string }[] };
      };
    expect(changed.session.members.map((each) => each.instance)).toContain("imac");
  });

  it("says no in a way the machine that asked can hear", async () => {
    const { ada, bob, project } = await withTwo();
    await bob.send("subscribe", { topic: projectLiveTopic(project) });
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
      rule: "request",
    });
    const id = (opened["session"] as { id: string }).id;
    await bob.value(TEAM_METHODS.liveRequestJoin, { session: id });
    bob.events.length = 0;

    await ada.value(TEAM_METHODS.liveAnswerJoin, { session: id, instance: "imac", admit: false });

    // On the project's topic, because the machine that asked is not in the room
    // and has nothing else to listen to.
    await bob.until(() => bob.events.some((each) =>
      (each.payload as { kind: string }).kind === "live-refused"));
    const refused = bob.events.find((each) =>
      (each.payload as { kind: string }).kind === "live-refused")?.payload as {
        session: string;
        instance: string;
      };
    expect(refused).toMatchObject({ session: id, instance: "imac" });
    // And still outside.
    expect((await bob.call(TEAM_METHODS.liveJoin, { session: id })).code).toBe("refused");
  });

  it("lets nobody but the opener answer for a room, and takes no for an answer twice", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, {
      project,
      revision: "rev-1",
      story: "story-1",
      rule: "request",
    });
    const id = (opened["session"] as { id: string }).id;
    await bob.value(TEAM_METHODS.liveRequestJoin, { session: id });

    expect((await bob.call(TEAM_METHODS.liveAnswerJoin, { session: id, instance: "imac", admit: true })).code)
      .toBe("refused");
    expect((await ada.call(TEAM_METHODS.liveAnswerJoin, { session: id, instance: "imac" })).code)
      .toBe("bad-params");

    await ada.value(TEAM_METHODS.liveAnswerJoin, { session: id, instance: "imac", admit: true });
    // Answering a request that is not outstanding is the state the caller wanted,
    // which is the state there is - the same rule leaving an empty room follows.
    await ada.value(TEAM_METHODS.liveAnswerJoin, { session: id, instance: "imac", admit: false });
  });

  it("is announced on the project it belongs to", async () => {
    const { ada, bob, project } = await withTwo();
    await bob.send("subscribe", { topic: projectLiveTopic(project) });
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));

    await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });

    await bob.until(() => bob.events.length > 0);
    expect(firstEventKind(bob)).toBe("live-opened");
  });

  it("gains a second machine when it joins", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const id = (opened["session"] as { id: string }).id;

    const joined = await bob.value(TEAM_METHODS.liveJoin, { session: id });
    const members = (joined["session"] as { members: { instance: string }[] }).members;
    expect(members.map((each) => each.instance).sort()).toEqual(["imac", "nomen"]);
  });

  it("carries what one machine says to the others, the speaker included", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const id = (opened["session"] as { id: string }).id;
    await bob.value(TEAM_METHODS.liveJoin, { session: id });
    await ada.send("subscribe", { topic: liveTopic(id) });
    await bob.send("subscribe", { topic: liveTopic(id) });

    await ada.value(TEAM_METHODS.liveSay, { session: id, payload: { caret: "row-14" } });

    await bob.until(() => bob.events.some((each) => each.topic === liveTopic(id)));
    await ada.until(() => ada.events.some((each) => each.topic === liveTopic(id)));
    const heard = bob.events.find((each) => each.topic === liveTopic(id))?.payload as {
      from: string;
      payload: { caret: string };
    };
    expect(heard.from).toBe("nomen");
    // Handed on exactly as it arrived: this server has read none of it.
    expect(heard.payload).toEqual({ caret: "row-14" });
  });

  it("refuses to carry anything from a machine that is not in it", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const id = (opened["session"] as { id: string }).id;

    const refusal = await bob.call(TEAM_METHODS.liveSay, { session: id, payload: null });
    expect(refusal.code).toBe("refused");
  });

  it("is closed by its opener and by nobody else", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const id = (opened["session"] as { id: string }).id;
    await bob.value(TEAM_METHODS.liveJoin, { session: id });

    expect((await bob.call(TEAM_METHODS.liveClose, { session: id })).code).toBe("refused");
    await ada.value(TEAM_METHODS.liveClose, { session: id });
    expect((await ada.value(TEAM_METHODS.liveList, { project }))["sessions"]).toEqual([]);
  });

  it("outlives a guest leaving, and ends when its opener does", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const id = (opened["session"] as { id: string }).id;
    await bob.value(TEAM_METHODS.liveJoin, { session: id });

    await bob.value(TEAM_METHODS.liveLeave, { session: id });
    expect(
      ((await ada.value(TEAM_METHODS.liveList, { project }))["sessions"] as unknown[]).length,
    ).toBe(1);

    await ada.value(TEAM_METHODS.liveLeave, { session: id });
    expect((await ada.value(TEAM_METHODS.liveList, { project }))["sessions"]).toEqual([]);
  });

  it("ends when its opener leaves, with somebody else still in it", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const id = (opened["session"] as { id: string }).id;
    await bob.value(TEAM_METHODS.liveJoin, { session: id });

    await ada.value(TEAM_METHODS.liveLeave, { session: id });

    expect((await bob.value(TEAM_METHODS.liveList, { project }))["sessions"]).toEqual([]);
  });

  it("ends when its opener's window closes, with somebody else still in it", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    await bob.value(TEAM_METHODS.liveJoin, {
      session: (opened["session"] as { id: string }).id,
    });

    await ada.value(TEAM_METHODS.clientsWithdraw, { project });

    expect((await bob.value(TEAM_METHODS.liveList, { project }))["sessions"]).toEqual([]);
  });

  it("ends when the last machine's socket dies, which is the same thing", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await bob.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    expect((opened["session"] as { id: string }).id).toBeTruthy();

    bob.close();

    // Polled rather than waited on as an event: what proves the room is gone is
    // that the list no longer holds it, and the list is a call.
    const started = Date.now();
    let open = 1;
    while (open > 0 && Date.now() - started < 4000) {
      open = ((await ada.value(TEAM_METHODS.liveList, { project }))["sessions"] as unknown[]).length;
    }
    expect(open).toBe(0);
  });

  it("ends when its opener's socket dies, with somebody else still in it", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    await bob.value(TEAM_METHODS.liveJoin, {
      session: (opened["session"] as { id: string }).id,
    });

    ada.close();

    const started = Date.now();
    let open = 1;
    while (open > 0 && Date.now() - started < 4000) {
      open = ((await bob.value(TEAM_METHODS.liveList, { project }))["sessions"] as unknown[]).length;
    }
    expect(open).toBe(0);
  });

  it("refuses a subscription to a room that is not open", async () => {
    const { ada } = await withTwo();
    const answer = await ada.send("subscribe", { topic: liveTopic("not-a-session") });
    expect(answer.code).toBe("not-found");
  });
});

describe("what is attached to a project without being in it", () => {
  it("comes back with the revision it was written against", async () => {
    const { ada, project } = await withTwo();
    await ada.value(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json", element: "row-14", revision: "rev-1" },
      kind: "review",
      body: JSON.stringify({ state: "needs-work" }),
    });

    const listed = await ada.value(TEAM_METHODS.overlayList, { project });
    const records = listed["records"] as {
      anchor: { revision: string; element: string };
      kind: string;
      author: string;
    }[];
    expect(records).toHaveLength(1);
    expect(records[0]?.anchor.revision).toBe("rev-1");
    expect(records[0]?.anchor.element).toBe("row-14");
    expect(records[0]?.author).toBe("ada");
  });

  it("insists a record says which revision it is about", async () => {
    const { ada, project } = await withTwo();
    const refusal = await ada.call(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json" },
      kind: "review",
      body: "{}",
    });
    expect(refusal.code).toBe("bad-params");
  });

  it("leaves the head absent where this server has read no repository", async () => {
    const { ada, project } = await withTwo();
    const listed = await ada.value(TEAM_METHODS.overlayList, { project });
    // Absent, and it must not be an empty string or a zero: a client that read
    // "not read yet" as "there are no revisions" would mark every record stale.
    expect(listed["head"]).toBeUndefined();
  });

  it("hands back the head this server last read, so a client can age a record", async () => {
    const { ada, project } = await withTwo({
      readings: {
        get: () => ({
          history: { revisions: 3, head: "rev-3" },
          file: { readable: false, reason: "not read in this test" },
        }),
      },
    });
    await ada.value(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
    });

    const listed = await ada.value(TEAM_METHODS.overlayList, { project });
    expect(listed["head"]).toBe("rev-3");
    // The comparison is the client's. This server says both numbers and no more.
    expect((listed["records"] as { anchor: { revision: string } }[])[0]?.anchor.revision).toBe(
      "rev-1",
    );
  });

  it("is one row however many times the same write arrives", async () => {
    const { ada, project } = await withTwo();
    const write = {
      project,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
      clientId: "the-same-write",
    };
    const first = await ada.value(TEAM_METHODS.overlayPut, write);
    const second = await ada.value(TEAM_METHODS.overlayPut, write);

    expect((second["record"] as { id: string }).id).toBe((first["record"] as { id: string }).id);
    expect(second["repeated"]).toBe(true);
    expect(
      ((await ada.value(TEAM_METHODS.overlayList, { project }))["records"] as unknown[]).length,
    ).toBe(1);
  });

  it("narrows to a document, an element and a kind", async () => {
    const { ada, project } = await withTwo();
    const base = { project, kind: "review", body: "{}" };
    await ada.value(TEAM_METHODS.overlayPut, {
      ...base,
      anchor: { document: "story/act-one.json", element: "row-14", revision: "rev-1" },
    });
    await ada.value(TEAM_METHODS.overlayPut, {
      ...base,
      anchor: { document: "story/act-one.json", element: "row-15", revision: "rev-1" },
    });
    await ada.value(TEAM_METHODS.overlayPut, {
      ...base,
      kind: "playtest",
      anchor: { document: "story/act-two.json", revision: "rev-1" },
    });

    const one = await ada.value(TEAM_METHODS.overlayList, {
      project,
      document: "story/act-one.json",
      element: "row-14",
    });
    expect((one["records"] as unknown[]).length).toBe(1);
    // The whole project's count travels with a narrowed read, so a screen
    // showing one row can still say how much else there is.
    expect(one["total"]).toBe(3);

    const kind = await ada.value(TEAM_METHODS.overlayList, { project, kind: "playtest" });
    expect((kind["records"] as unknown[]).length).toBe(1);
  });

  it("tells a project's watchers, once, and not for a repeat", async () => {
    const { ada, bob, project } = await withTwo();
    await bob.send("subscribe", { topic: projectOverlayTopic(project) });
    const write = {
      project,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
      clientId: "once",
    };

    await ada.value(TEAM_METHODS.overlayPut, write);
    await bob.until(() => bob.events.length > 0);
    await ada.value(TEAM_METHODS.overlayPut, write);

    // Nothing to wait for, so the check is that a second one has not turned up
    // by the time another round trip has been and gone.
    await ada.value(TEAM_METHODS.overlayList, { project });
    expect(bob.events).toHaveLength(1);
    expect(firstEventKind(bob)).toBe("overlay-put");
  });

  it("moves a record forward onto a new revision, which is what following the head is", async () => {
    const { ada, project } = await withTwo();
    const written = await ada.value(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json", element: "row-14", revision: "rev-1" },
      kind: "review",
      body: JSON.stringify({ state: "needs-work" }),
    });
    const id = (written["record"] as { id: string }).id;

    const moved = await ada.value(TEAM_METHODS.overlayPut, {
      id,
      anchor: { revision: "rev-2" },
      body: JSON.stringify({ state: "looked-again" }),
    });
    const record = moved["record"] as {
      anchor: { revision: string; element: string };
      body: string;
    };
    expect(record.anchor.revision).toBe("rev-2");
    // The place did not move. A record that changed which element it was about
    // would be a different record.
    expect(record.anchor.element).toBe("row-14");
    expect(JSON.parse(record.body)).toEqual({ state: "looked-again" });
    expect(
      ((await ada.value(TEAM_METHODS.overlayList, { project }))["records"] as unknown[]).length,
    ).toBe(1);
  });

  it("is not written, replaced or taken off by a viewer, who reads what is attached", async () => {
    // A viewer could fill a project to its ceiling - twenty thousand records of
    // sixty-four kilobytes - and nobody but the viewer could take one off.
    const { ada, bob, project, team } = await withTwo();
    const bobId = requireUser(team.database, "bob").id;
    const mine = await bob.value(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
    });
    const id = (mine["record"] as { id: string }).id;
    await ada.send("subscribe", { topic: projectOverlayTopic(project) });

    setProjectMember(team.database, { projectId: project, userId: bobId, role: "viewer" });

    const fresh = await bob.call(TEAM_METHODS.overlayPut, {
      project,
      anchor: { revision: "rev-1" },
      kind: "review",
      body: "{}",
    });
    expect(fresh.code).toBe("refused");
    // Having written it as an editor does not keep the pen in a viewer's hand.
    expect((await bob.call(TEAM_METHODS.overlayPut, { id, anchor: { revision: "rev-2" }, body: "{\"later\":true}" })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.overlayDrop, { id })).code).toBe("refused");

    const listed = (await bob.value(TEAM_METHODS.overlayList, { project }))["records"] as { id: string; body: string }[];
    expect(listed).toMatchObject([{ id, body: "{}" }]);
    await ada.value(TEAM_METHODS.serverPing, {});
    expect(ada.events).toEqual([]);
  });

  it("is out of reach of whoever wrote it once they are out of the project", async () => {
    // Authorship was the only thing asked, so somebody removed from a project
    // went on rewriting and dropping what they had left in it, and every change
    // was announced to the people still there.
    const { ada, bob, project, team } = await withTwo();
    const written = await bob.value(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
    });
    const id = (written["record"] as { id: string }).id;
    await ada.send("subscribe", { topic: projectOverlayTopic(project) });

    removeProjectMember(team.database, project, requireUser(team.database, "bob").id);

    // What a record that is not there answers, for each: not-found, and nothing.
    const missing = await bob.call(TEAM_METHODS.overlayPut, { id: randomUUID(), anchor: { revision: "rev-2" }, body: "{}" });
    const replaced = await bob.call(TEAM_METHODS.overlayPut, { id, anchor: { revision: "rev-2" }, body: "{\"mine\":true}" });
    expect(replaced.code).toBe("not-found");
    expect(replaced.message).toBe(missing.message);
    expect(await bob.value(TEAM_METHODS.overlayDrop, { id })).toEqual({});

    const kept = (await ada.value(TEAM_METHODS.overlayList, { project }))["records"] as { id: string; body: string }[];
    expect(kept).toMatchObject([{ id, body: "{}" }]);
    expect(ada.events).toEqual([]);
  });

  it("is taken off by an owner of the project, whoever wrote it", async () => {
    const { ada, bob, project } = await withTwo();
    const written = await bob.value(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
    });
    const id = (written["record"] as { id: string }).id;
    await bob.send("subscribe", { topic: projectOverlayTopic(project) });

    // Replacing stays the author's: nobody's words are rewritten under their name.
    expect((await ada.call(TEAM_METHODS.overlayPut, { id, anchor: { revision: "rev-2" }, body: "{}" })).code).toBe("refused");
    await ada.value(TEAM_METHODS.overlayDrop, { id });

    expect((await ada.value(TEAM_METHODS.overlayList, { project }))["records"]).toEqual([]);
    await bob.until(() => bob.events.length > 0);
    expect(bob.events[0]?.payload).toMatchObject({ kind: "overlay-dropped", record: id });
  });

  it("is replaced by its author alone, and taken off by nobody but its author and the owners", async () => {
    const { ada, bob, project } = await withTwo();
    const written = await ada.value(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
    });
    const id = (written["record"] as { id: string }).id;

    const refused = await bob.call(TEAM_METHODS.overlayPut, {
      id,
      anchor: { revision: "rev-2" },
      body: "{}",
    });
    expect(refused.code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.overlayDrop, { id })).code).toBe("refused");

    await ada.value(TEAM_METHODS.overlayDrop, { id });
    expect((await ada.value(TEAM_METHODS.overlayList, { project }))["records"]).toEqual([]);
  });

  it("says nothing went wrong when what was dropped is already gone", async () => {
    const { ada, project } = await withTwo();
    const written = await ada.value(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
    });
    const id = (written["record"] as { id: string }).id;
    await ada.value(TEAM_METHODS.overlayDrop, { id });
    expect((await ada.call(TEAM_METHODS.overlayDrop, { id })).code).toBeUndefined();
  });

  it("goes with the project when the project is taken off this server", async () => {
    const { ada, team, project } = await withTwo();
    await ada.value(TEAM_METHODS.overlayPut, {
      project,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
    });

    forgetProject(team.database, project);

    const rows = team.database.prepare("SELECT COUNT(*) AS total FROM overlay").get() as {
      total: number;
    };
    expect(rows.total).toBe(0);
  });

  it("ends a page at the bytes on it rather than only at the count", async () => {
    const { ada, team, project } = await withTwo();
    const author = requireUser(team.database, "ada").id;
    // Ten of these are the page budget, so the eleventh is what the ceiling has
    // to stop. A little under a tenth each, because a record weighs its anchor
    // and its kind as well as its body. Written straight into the store: what is
    // being checked is the size of the answer, not the write path.
    const body = "b".repeat(PAGE_BYTES_LIMIT / 10 - 64);
    for (let index = 0; index < 12; index += 1) {
      putOverlay(team.database, {
        projectId: project,
        revision: "rev-1",
        anchor: { document: "story/act-one.json", revision: "rev-1" },
        kind: "review",
        body,
        authorId: author,
        now: 1_700_000_000_000 + index,
      });
    }

    // Asked for every one of them by count, and answered with as many as the
    // bytes allow.
    const first = await ada.value(TEAM_METHODS.overlayList, { project, limit: MAXIMUM_LIMIT });
    const page = first["records"] as { id: string; body: string }[];
    expect(page).toHaveLength(10);
    expect(page.reduce((total, record) => total + record.body.length, 0)).toBeLessThanOrEqual(
      PAGE_BYTES_LIMIT,
    );
    expect(typeof first["cursor"]).toBe("string");
    // The count beside the page is still the whole of what the project holds.
    expect(first["total"]).toBe(12);

    const rest = await ada.value(TEAM_METHODS.overlayList, {
      project,
      limit: MAXIMUM_LIMIT,
      before: first["cursor"],
    });
    const tail = rest["records"] as { id: string }[];
    expect(tail).toHaveLength(2);
    expect(rest["cursor"]).toBeUndefined();
    // No record is on both pages and none was skipped between them.
    expect(new Set([...page, ...tail].map((record) => record.id)).size).toBe(12);
  });

  it("puts one record on a page even where that record is larger than the budget", async () => {
    const { team, project } = await withTwo();
    const author = requireUser(team.database, "ada").id;
    for (let index = 0; index < 2; index += 1) {
      putOverlay(team.database, {
        projectId: project,
        revision: "rev-1",
        anchor: { document: "story/act-one.json", revision: "rev-1" },
        kind: "review",
        body: "b".repeat(64),
        authorId: author,
        now: 1_700_000_000_000 + index,
      });
    }

    // Read with a budget smaller than one record, which the field limits mean
    // the method itself cannot produce. A page that came back empty here would
    // be a cursor that never moved and a record nobody could ever read past.
    const query = { projectId: project, limit: 500, limitBytes: 8 };
    const first = listOverlay(team.database, query);
    expect(first.records).toHaveLength(1);
    expect(first.cursor).toBeDefined();

    const rest = listOverlay(team.database, { ...query, before: first.cursor as string });
    expect(rest.records).toHaveLength(1);
    expect(rest.cursor).toBeUndefined();
  });
});

describe("how much of a project's overlay this server will hold", () => {
  /**
   * Fill a project to `count` records, writing them straight into the table.
   *
   * Around the store rather than through it, because putting twenty thousand
   * records one at a time would count the table twenty thousand times to prove
   * something about the twenty thousand and first.
   */
  function fill(team: Harness, project: string, author: string, count: number): void {
    const insert = team.database.prepare(
      `INSERT INTO overlay (id, project_id, revision, document, element, kind, body,
         author_id, created_at, updated_at)
       VALUES (?, ?, 'rev-1', 'story/act-one.json', ?, 'review', '{}', ?, ?, ?)`,
    );
    team.database.exec("BEGIN IMMEDIATE");
    for (let index = 0; index < count; index += 1) {
      const at = 1_700_000_000_000 + index;
      insert.run(randomUUID(), project, `row-${index}`, author, at, at);
    }
    team.database.exec("COMMIT");
  }

  /** One record put over the session, with whatever is worth varying. */
  function record(project: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      project,
      anchor: { document: "story/act-one.json", element: "row-new", revision: "rev-1" },
      kind: "review",
      body: "{}",
      ...extra,
    };
  }

  it("refuses a record past the ceiling, and names the way back under it", async () => {
    const { team, ada, project } = await withTwo();
    fill(team, project, requireUser(team.database, "ada").id, PROJECT_OVERLAY_LIMIT);

    const refusal = await ada.send("call", {
      method: TEAM_METHODS.overlayPut,
      params: record(project),
    });

    // Refused rather than bad params: nothing about the call is wrong, the
    // project is full. Without this an authenticated account could put sixty-
    // four kilobytes into this server's database as often as it liked.
    expect(refusal.code).toBe("refused");
    // The sentence names the way out, because there is one and it is the
    // caller's to take - nothing here decides which of somebody's marks has
    // stopped mattering.
    expect(refusal.message).toContain("overlay.drop");
    expect(countOverlay(team.database, project)).toBe(PROJECT_OVERLAY_LIMIT);
  });

  it("takes the record that reaches the ceiling, and refuses the one after it", async () => {
    const { team, ada, project } = await withTwo();
    fill(team, project, requireUser(team.database, "ada").id, PROJECT_OVERLAY_LIMIT - 1);

    await ada.value(TEAM_METHODS.overlayPut, record(project));

    expect(countOverlay(team.database, project)).toBe(PROJECT_OVERLAY_LIMIT);
    expect((await ada.call(TEAM_METHODS.overlayPut, record(project))).code).toBe("refused");
  });

  it("goes on replacing a record that is already there", async () => {
    const { team, ada, project } = await withTwo();
    const written = await ada.value(TEAM_METHODS.overlayPut, record(project));
    fill(team, project, requireUser(team.database, "ada").id, PROJECT_OVERLAY_LIMIT - 1);

    const replaced = await ada.value(
      TEAM_METHODS.overlayPut,
      record(project, { id: (written["record"] as { id: string }).id, body: '{"state":"done"}' }),
    );

    // A replacement adds no row, so a full project is not a project whose marks
    // can no longer be moved forward onto a new head - which is the one thing a
    // client holding stale records most needs to be able to do.
    expect((replaced["record"] as { body: string }).body).toBe('{"state":"done"}');
    expect(countOverlay(team.database, project)).toBe(PROJECT_OVERLAY_LIMIT);
  });

  it("takes a new record again once one has been dropped", async () => {
    const { team, ada, project } = await withTwo();
    const written = await ada.value(TEAM_METHODS.overlayPut, record(project));
    fill(team, project, requireUser(team.database, "ada").id, PROJECT_OVERLAY_LIMIT - 1);
    expect((await ada.call(TEAM_METHODS.overlayPut, record(project))).code).toBe("refused");

    await ada.value(TEAM_METHODS.overlayDrop, { id: (written["record"] as { id: string }).id });

    // The way out the refusal names, and it works: this is a ceiling on what a
    // project holds at once rather than on what it may ever have written.
    await ada.value(TEAM_METHODS.overlayPut, record(project));
    expect(countOverlay(team.database, project)).toBe(PROJECT_OVERLAY_LIMIT);
  });

  it("answers a repeat of a write that already landed rather than refusing it", async () => {
    const { team, ada, project } = await withTwo();
    const first = await ada.value(TEAM_METHODS.overlayPut, record(project, { clientId: "once" }));
    fill(team, project, requireUser(team.database, "ada").id, PROJECT_OVERLAY_LIMIT - 1);

    const second = await ada.value(TEAM_METHODS.overlayPut, record(project, { clientId: "once" }));

    // The retry of a write whose answer was lost when a socket dropped. It is
    // answered with its own row, not told the project is full - being refused
    // because of the record it already wrote is the one way a client could be
    // made to loop by the thing meant to stop looping.
    expect((second["record"] as { id: string }).id).toBe((first["record"] as { id: string }).id);
    expect(second["repeated"]).toBe(true);
  });
});

/**
 * What the figure every client is sized from is measured against.
 *
 * ANSWER_BYTES_LIMIT is derived from the page limits rather than measured, and a
 * derivation nobody checks is a number. These compose the largest answer each
 * list can be made to produce - once with rows as heavy as this server stores
 * one, once with as many rows as it will put on a page - and weigh what actually
 * went on the wire. They are what fails if a field limit or a page limit is
 * raised without moving the figure the transport ceilings are taken off.
 */
describe("the largest answer this server composes", () => {
  async function withProject(): Promise<{ team: Harness; ada: Client; project: string }> {
    const team = await harness();
    const adaId = await account(team.database, "ada");
    const made = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: adaId,
    });
    return { team, ada: await team.connect(team.tokenFor("ada")), project: made.id };
  }

  /** How large the answer was, as the socket carried it. */
  function sent(answer: Record<string, unknown>): number {
    return Buffer.byteLength(JSON.stringify(answer), "utf-8");
  }

  it("fits a page of the heaviest threads it stores", async () => {
    const { team, ada, project } = await withProject();
    const author = requireUser(team.database, "ada").id;
    const field = "a".repeat(ANCHOR_FIELD_LIMIT);
    for (let index = 0; index < 15; index += 1) {
      createThread(team.database, {
        projectId: project,
        anchor: { document: field, element: field, revision: field },
        kind: "suggestion",
        createdBy: author,
        body: "b".repeat(COMMENT_BODY_LIMIT),
        suggestion: "s".repeat(SUGGESTION_LIMIT),
        now: 1_700_000_000_000 + index,
      });
    }

    const answer = await ada.value(TEAM_METHODS.threadsList, { project, limit: MAXIMUM_PAGE });
    expect((answer["threads"] as unknown[]).length).toBeGreaterThan(0);
    expect(sent(answer)).toBeLessThanOrEqual(ANSWER_BYTES_LIMIT);
  });

  it("fits a page of the heaviest overlay records it stores", async () => {
    const { team, ada, project } = await withProject();
    const author = requireUser(team.database, "ada").id;
    const field = "a".repeat(ANCHOR_FIELD_LIMIT);
    // Enough to fill a page by weight. An anchor of three full fields is most of
    // what one of these records weighs, which is why the anchor is weighed.
    for (let index = 0; index < 700; index += 1) {
      putOverlay(team.database, {
        projectId: project,
        revision: field,
        anchor: { document: field, element: field, revision: field },
        kind: "k".repeat(INSTANCE_FIELD_LIMIT),
        body: "b".repeat(64),
        authorId: author,
        instance: "i".repeat(INSTANCE_FIELD_LIMIT),
        now: 1_700_000_000_000 + index,
      });
    }

    const answer = await ada.value(TEAM_METHODS.overlayList, { project, limit: MAXIMUM_LIMIT });
    expect((answer["records"] as unknown[]).length).toBeGreaterThan(0);
    expect(sent(answer)).toBeLessThanOrEqual(ANSWER_BYTES_LIMIT);
  });

  it("fits a page of as many overlay records as it will carry", async () => {
    const { team, ada, project } = await withProject();
    const author = requireUser(team.database, "ada").id;
    // The other extreme, and the one the byte ceiling never reaches: rows small
    // enough that the count is what ends the page, so what is weighed here is
    // the fields around two thousand rows rather than what is in them.
    //
    // Written in one transaction, because otherwise this is two thousand
    // commits and the setup takes several seconds of waiting on a disk while
    // proving nothing. What is under test is the answer, not what it costs to
    // arrange one.
    team.database.exec("BEGIN");
    for (let index = 0; index < MAXIMUM_LIMIT + 10; index += 1) {
      putOverlay(team.database, {
        projectId: project,
        revision: "r",
        anchor: { document: "d", element: "e", revision: "r" },
        kind: "k",
        body: "b",
        authorId: author,
        now: 1_700_000_000_000 + index,
      });
    }
    team.database.exec("COMMIT");

    const answer = await ada.value(TEAM_METHODS.overlayList, { project, limit: MAXIMUM_LIMIT });
    expect((answer["records"] as unknown[]).length).toBe(MAXIMUM_LIMIT);
    expect(sent(answer)).toBeLessThanOrEqual(ANSWER_BYTES_LIMIT);
  });

  it("fits the project list and the member list it answers with", async () => {
    const team = await harness();
    const author = await account(team.database, "ada");
    for (let index = 0; index < 400; index += 1) {
      createProject(team.database, {
        id: newProjectId(),
        name: `project-${index}`,
        description: "d".repeat(4 * 1024),
        createdBy: author,
      });
    }
    const client = await team.connect(team.tokenFor("ada"));

    expect(sent(await client.value(TEAM_METHODS.projectsList))).toBeLessThanOrEqual(
      ANSWER_BYTES_LIMIT,
    );
    expect(sent(await client.value(TEAM_METHODS.membersList))).toBeLessThanOrEqual(
      ANSWER_BYTES_LIMIT,
    );
  });
});

/* ------------------------------------------------------ administration */

/**
 * A loreserver health check, stood in for, counting what asks it.
 *
 * The status is the one answer on this server that reaches off the process, and
 * the whole of what its cache is for is that asking twice does not ask twice.
 * Nothing but a real listener can be counted, so there is one.
 */
async function healthCheck(): Promise<{ port: number; asked: () => number }> {
  let asked = 0;
  const server = createServer((_request, response) => {
    asked += 1;
    response.writeHead(200).end("ok");
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { port, asked: () => asked };
}

/**
 * A port number nothing is listening on.
 *
 * Taken by binding to whatever the system offers and letting go of it again, so
 * that the number is one this machine had free a moment ago rather than one the
 * test hopes is free. Naming a fixed port would make every test that wants a
 * closed one fail on a machine that happens to be running the thing that
 * ordinarily listens there - which, for a Team server's own suite, is the
 * machine of anybody working on it.
 *
 * There is a moment between letting go and using it in which something else
 * could take it. Nothing can close that window, and this is the narrow version
 * of it: the alternative is a constant that is wrong for a whole class of
 * machines rather than for an instant.
 */
async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A server with an operator and somebody who is not one, both connected. */
async function administered(extra: Partial<TeamService> = {}): Promise<{
  team: Harness;
  ada: Client;
  bob: Client;
}> {
  const team = await harness(extra);
  await account(team.database, "ada", { groups: [ADMIN_ROLE] });
  await account(team.database, "bob");
  return {
    team,
    ada: await team.connect(team.tokenFor("ada")),
    bob: await team.connect(team.tokenFor("bob")),
  };
}

/** Every method of the family that only reads, named once. */
const ADMIN_READS = [
  TEAM_METHODS.adminUsersList,
  TEAM_METHODS.adminSettingsList,
  TEAM_METHODS.adminKeysList,
  TEAM_METHODS.adminAuditList,
  TEAM_METHODS.adminServerStatus,
  TEAM_METHODS.adminWebhooksList,
  TEAM_METHODS.adminDocumentsStatus,
  TEAM_METHODS.adminStorageList,
  TEAM_METHODS.adminBackupsList,
  TEAM_METHODS.adminPoliciesList,
];

/** Reads that need an account named, so are only tested at the gate. */
const ADMIN_LOOKUPS = [TEAM_METHODS.adminUsersPolicy];

/** Every method of the family that changes something. */
const ADMIN_WRITES = [
  TEAM_METHODS.adminUsersCreate,
  TEAM_METHODS.adminUsersDisable,
  TEAM_METHODS.adminUsersEnable,
  TEAM_METHODS.adminUsersGrantAdmin,
  TEAM_METHODS.adminUsersRevokeAdmin,
  TEAM_METHODS.adminUsersSetCreator,
  TEAM_METHODS.adminUsersRevokeTokens,
  TEAM_METHODS.adminTokensMint,
  TEAM_METHODS.adminSettingsSet,
  TEAM_METHODS.adminKeysRotate,
  TEAM_METHODS.adminKeysRetire,
  TEAM_METHODS.adminBrandSet,
  TEAM_METHODS.adminWebhooksCreate,
  TEAM_METHODS.adminWebhooksDelete,
  TEAM_METHODS.adminWebhooksTest,
  TEAM_METHODS.adminWebhooksDeliveries,
  TEAM_METHODS.adminWebhooksRedeliver,
  TEAM_METHODS.adminEmailTest,
  TEAM_METHODS.adminUsersResetLink,
  TEAM_METHODS.adminUsersResetTwoFactor,
  TEAM_METHODS.adminBackupsCreate,
  TEAM_METHODS.adminPoliciesSave,
  TEAM_METHODS.adminPoliciesDelete,
  TEAM_METHODS.adminUsersPolicySet,
  TEAM_METHODS.adminUsersDelete,
  TEAM_METHODS.adminUsersLock,
  TEAM_METHODS.adminUsersUnlock,
  TEAM_METHODS.adminUsersUpdate,
];

/** Both halves, which is what the gate has to cover. */
const ADMIN_METHODS = [...ADMIN_READS, ...ADMIN_LOOKUPS, ...ADMIN_WRITES];

describe("who may administer a server", () => {
  it("names every method of the family in the lists the gate is tested against", () => {
    // The lists above are written by hand, and a method added to the family and
    // not to them would be a method nothing here proves is gated at all. This is
    // what makes forgetting one a failing test rather than an open door.
    const family = Object.values(TEAM_METHODS).filter((name) => name.startsWith("admin."));

    expect([...ADMIN_METHODS].sort()).toEqual([...family].sort());
  });

  it("refuses every one of these methods to somebody who is not an operator", async () => {
    const { bob } = await administered();

    for (const method of ADMIN_METHODS) {
      // No parameters, on the writes as well: the gate is in front of the
      // handler, so a caller who may not do this is refused before anything it
      // sent is read. A `bad-params` here would mean the order was the other way
      // round, and a client would be learning what a method takes by being told
      // off for getting it wrong.
      expect((await bob.call(method)).code, method).toBe("refused");
    }
  });

  it("answers every read to an operator", async () => {
    const { ada } = await administered();

    for (const method of ADMIN_READS) {
      expect((await ada.call(method)).code, method).toBeUndefined();
    }
  });

  it("stops an account administering the moment it is taken out of the group", async () => {
    // The caller is identified for every call rather than when the session
    // opened, which is what makes this true: an account demoted while its
    // socket is open stops being able to administer at once, not when its token
    // expires.
    const { team, ada } = await administered();
    expect((await ada.call(TEAM_METHODS.adminUsersList)).code).toBeUndefined();

    setAdmin(team.database, "ada", false);

    expect((await ada.call(TEAM_METHODS.adminUsersList)).code).toBe("refused");
  });

  it("lets an account administer the moment it is put in the group", async () => {
    const { team, bob } = await administered();
    expect((await bob.call(TEAM_METHODS.adminUsersList)).code).toBe("refused");

    setAdmin(team.database, "bob", true);

    expect((await bob.call(TEAM_METHODS.adminUsersList)).code).toBeUndefined();
  });

  it("tells everybody this server can be administered, and each of them whether they may", async () => {
    // Two facts, deliberately kept apart. The capability says this build has a
    // management surface; the account says whether whoever holds the socket may
    // draw it. Folding them together would leave a client unable to tell an
    // older server from a refusal, which are different sentences to show a
    // person and only one of them is about them.
    const { ada, bob } = await administered();

    expect(ada.hello?.capabilities).toContain("admin");
    expect(bob.hello?.capabilities).toContain("admin");
    expect(ada.hello?.account.operator).toBe(true);
    expect(bob.hello?.account.operator).toBe(false);
    expect(bob.hello?.methods).toContain(TEAM_METHODS.adminUsersList);
  });
});

describe("the accounts, as an operator reads them", () => {
  it("carries what an operator needs and a member list deliberately does not", async () => {
    const { team, ada } = await administered();
    revokeUserTokens(team.database, "bob");

    const users = (await ada.value(TEAM_METHODS.adminUsersList))["users"] as Record<
      string,
      unknown
    >[];
    const bob = users.find((user) => user["username"] === "bob");

    expect(bob).toMatchObject({
      username: "bob",
      displayName: "bob",
      groups: [],
      operator: false,
      disabled: false,
      serviceAccount: false,
    });
    expect(bob?.["id"]).toBeTypeOf("string");
    expect(bob?.["createdAt"]).toBeTypeOf("number");
    // Which is exactly what a member list leaves out.
    expect(bob?.["tokensInvalidatedAt"]).toBeTypeOf("number");
  });

  it("says which groups an account is in, as a list rather than as one string", async () => {
    // A role is however many groups an account is in. A joined string would
    // make every reader take it apart again, and would break the first time a
    // group name held the separator.
    const { ada } = await administered();

    const users = (await ada.value(TEAM_METHODS.adminUsersList))["users"] as Record<
      string,
      unknown
    >[];

    expect(users.find((user) => user["username"] === "ada")?.["groups"]).toEqual([ADMIN_ROLE]);
    expect(users.find((user) => user["username"] === "bob")?.["groups"]).toEqual([]);
  });

  it("leaves out what it does not know rather than sending a nought for it", async () => {
    const { ada } = await administered();

    const users = (await ada.value(TEAM_METHODS.adminUsersList))["users"] as Record<
      string,
      unknown
    >[];

    for (const user of users) {
      expect(user).not.toHaveProperty("tokensInvalidatedAt");
      expect(user).not.toHaveProperty("email");
    }
  });

  it("pages, and the cursor it hands back carries on where the page ended", async () => {
    const team = await harness();
    await account(team.database, "ada", { groups: [ADMIN_ROLE] });
    for (const name of ["bee", "cleo", "dee", "eve"]) {
      await account(team.database, name);
    }
    const ada = await team.connect(team.tokenFor("ada"));

    const seen: string[] = [];
    let cursor: unknown;
    for (;;) {
      const page = await ada.value(TEAM_METHODS.adminUsersList, {
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      seen.push(...(page["users"] as { username: string }[]).map((user) => user.username));
      if (page["cursor"] === undefined) {
        break;
      }
      cursor = page["cursor"];
    }

    // Neither repeated nor skipped, which is the whole of what the id in the
    // cursor is there for: these five were made within a millisecond or two of
    // each other.
    expect(seen).toHaveLength(5);
    expect([...seen].sort()).toEqual(["ada", "bee", "cleo", "dee", "eve"]);
  });

  it("says nothing follows the last page", async () => {
    const { ada } = await administered();

    const page = await ada.value(TEAM_METHODS.adminUsersList, { limit: 50 });

    expect((page["users"] as unknown[]).length).toBe(2);
    expect(page["cursor"]).toBeUndefined();
  });

  it("caps a page at what this server will read rather than at what was asked for", async () => {
    const { ada } = await administered();

    // Answered rather than refused: a caller asking for everything gets a page
    // it can draw, and the cursor is how it gets the rest.
    expect((await ada.call(TEAM_METHODS.adminUsersList, { limit: 100_000 })).code).toBeUndefined();
  });

  it("refuses a limit that is not a whole number of at least one", async () => {
    const { ada } = await administered();

    expect((await ada.call(TEAM_METHODS.adminUsersList, { limit: 0 })).code).toBe("bad-params");
    expect((await ada.call(TEAM_METHODS.adminUsersList, { limit: "lots" })).code).toBe(
      "bad-params",
    );
  });

  it("starts again from the top for a cursor it cannot read", async () => {
    const { ada } = await administered();

    const page = await ada.value(TEAM_METHODS.adminUsersList, { cursor: "not a cursor" });

    expect((page["users"] as unknown[]).length).toBe(2);
  });
});

describe("the decisions, as an operator reads them", () => {
  it("hands them over newest first, and pages without repeating or skipping one", async () => {
    const { team, ada } = await administered();
    for (let index = 0; index < 5; index += 1) {
      recordDecision(team.database, {
        at: Date.parse("2026-08-11T09:00:00Z") + index,
        username: "ada",
        resource: "harbour",
        allowed: index % 2 === 0,
        detail: `reason ${index}`,
      });
    }

    const first = await ada.value(TEAM_METHODS.adminAuditList, { limit: 2 });
    expect((first["decisions"] as { detail: string }[]).map((row) => row.detail)).toEqual([
      "reason 4",
      "reason 3",
    ]);

    const second = await ada.value(TEAM_METHODS.adminAuditList, {
      limit: 2,
      cursor: first["cursor"],
    });
    expect((second["decisions"] as { detail: string }[]).map((row) => row.detail)).toEqual([
      "reason 2",
      "reason 1",
    ]);

    const third = await ada.value(TEAM_METHODS.adminAuditList, {
      limit: 2,
      cursor: second["cursor"],
    });
    expect((third["decisions"] as { detail: string }[]).map((row) => row.detail)).toEqual([
      "reason 0",
    ]);
    expect(third["cursor"]).toBeUndefined();
  });

  it("carries every part of a decision as a named field", async () => {
    const { team, ada } = await administered();
    recordDecision(team.database, {
      at: Date.parse("2026-08-11T09:00:00Z"),
      username: "cleo",
      resource: "lighthouse",
      allowed: false,
      detail: "no grant",
    });

    const [only] = (await ada.value(TEAM_METHODS.adminAuditList))["decisions"] as Record<
      string,
      unknown
    >[];

    expect(only).toMatchObject({
      at: Date.parse("2026-08-11T09:00:00Z"),
      username: "cleo",
      resource: "lighthouse",
      allowed: false,
      detail: "no grant",
    });
    // The row key, so that a list of rows which are otherwise identical can be
    // keyed on something.
    expect(only?.["id"]).toBeTypeOf("number");
  });

  it("says a server nothing has been asked of has been asked nothing", async () => {
    const { ada } = await administered();

    const page = await ada.value(TEAM_METHODS.adminAuditList);

    expect(page["decisions"]).toEqual([]);
    expect(page["cursor"]).toBeUndefined();
  });
});

describe("the settings, as an operator reads them", () => {
  it("answers whole rather than a page at a time", async () => {
    // The rows are a literal in the function that builds them, so there is no
    // query behind this that could return more of them and nothing for a cursor
    // to be a cursor over.
    const { ada } = await administered();

    const answer = await ada.value(TEAM_METHODS.adminSettingsList);

    expect((answer["settings"] as unknown[]).length).toBeGreaterThan(0);
    expect(answer).not.toHaveProperty("cursor");
  });

  it("marks a row editable only where this server has somewhere to put the value", async () => {
    const { ada } = await administered();

    const settings = (await ada.value(TEAM_METHODS.adminSettingsList))["settings"] as {
      label: string;
      editable: boolean;
    }[];

    expect(settings.filter((row) => row.editable).map((row) => row.label)).toEqual([
      "name",
      "collaboration",
      "repeat publishes",
      "who makes projects",
      "who removes projects",
      "others in a new project",
      "edit log kept (days)",
      "sign-in token",
      "repository token",
      ...POLICIES.map((policy) => policy.label),
    ]);
  });

  it("sends each row as an object with named fields", async () => {
    const { ada } = await administered();

    const settings = (await ada.value(TEAM_METHODS.adminSettingsList))["settings"] as Record<
      string,
      unknown
    >[];

    for (const row of settings) {
      expect(row["group"]).toBeTypeOf("string");
      expect(row["label"]).toBeTypeOf("string");
      expect(row["value"]).toBeTypeOf("string");
      expect(row["editable"]).toBeTypeOf("boolean");
    }
  });
});

describe("the signing keys, as an operator reads them", () => {
  it("names the key that signs, and every key that is kept", async () => {
    const { team, ada } = await administered();
    const first = team.keys.signingKey.kid;
    const second = await team.keys.rotate();

    const keys = (await ada.value(TEAM_METHODS.adminKeysList))["keys"] as Record<
      string,
      unknown
    >[];

    expect(keys.map((key) => key["kid"])).toContain(first);
    expect(keys.find((key) => key["kid"] === second.kid)?.["signing"]).toBe(true);
    expect(keys.find((key) => key["kid"] === first)?.["signing"]).toBe(false);
    expect(keys.every((key) => key["retired"] === false)).toBe(true);
  });

  it("keeps a retired key on the list rather than letting it disappear", async () => {
    // Rotated and retired before anybody signs in, because retiring a key ends
    // every session whose token it signed - which is the point of retiring one,
    // and not what this test is about.
    const team = await harness();
    await account(team.database, "ada", { groups: [ADMIN_ROLE] });
    const retiring = team.keys.signingKey.kid;
    await team.keys.rotate();
    await team.keys.retire(retiring);
    const ada = await team.connect(team.tokenFor("ada"));

    const keys = (await ada.value(TEAM_METHODS.adminKeysList))["keys"] as Record<
      string,
      unknown
    >[];

    expect(keys.find((key) => key["kid"] === retiring)?.["retired"]).toBe(true);
    expect(keys.find((key) => key["kid"] === retiring)?.["signing"]).toBe(false);
  });

  it("carries the public half of a key and nothing else", async () => {
    const { ada } = await administered();

    const keys = (await ada.value(TEAM_METHODS.adminKeysList))["keys"] as Record<
      string,
      unknown
    >[];

    for (const key of keys) {
      expect(Object.keys(key).sort()).toEqual(["kid", "retired", "serial", "signing"]);
    }
  });

  it("says how many keys this server holds beside the ones it listed", async () => {
    const { team, ada } = await administered();
    await team.keys.rotate();

    const answer = await ada.value(TEAM_METHODS.adminKeysList);

    // The honest field a bounded answer carries in place of a cursor: a list
    // shorter than this was cut. It is here on every answer rather than only on
    // a cut one, so a client reads it the same way whatever it is holding.
    expect(answer["total"]).toBe(2);
    expect((answer["keys"] as unknown[]).length).toBe(2);
  });

  it("stops at a ceiling, keeping the newest and the one that signs", () => {
    // Driven through the answer builder rather than through a server, because
    // the ceiling is a thousand and generating a thousand key pairs to reach it
    // would be minutes of RSA for one assertion. The store hands its keys over
    // newest serial first, which is the order this stands in for.
    const held = Array.from({ length: 1500 }, (_, index) => ({
      kid: `kid-${String(1500 - index).padStart(4, "0")}`,
      serial: 1500 - index,
      retired: false,
    }));

    const answer = keyAnswer(held, "kid-1500");

    expect(answer.keys).toHaveLength(1000);
    // The newest end is what is kept, so the key that signs and every key still
    // verifying a token somebody holds is on the list whatever was cut. Losing
    // the signing key off the end would be worse than the unbounded answer.
    expect(answer.keys[0]?.kid).toBe("kid-1500");
    expect(answer.keys[0]?.signing).toBe(true);
    expect(answer.keys.at(-1)?.serial).toBe(501);
    expect(answer.total).toBe(1500);
  });

});

describe("what this server is", () => {
  it("says what it is, what it can reach, and how much of each thing it holds", async () => {
    const health = await healthCheck();
    const { team, ada } = await administered({ healthPort: health.port });
    recordDecision(team.database, {
      username: "ada",
      resource: "harbour",
      allowed: true,
      detail: "owner",
    });

    const status = await ada.value(TEAM_METHODS.adminServerStatus);

    expect(status["version"]).toBeTypeOf("string");
    expect(status["root"]).toBe(team.service.root);
    expect(status["accounts"]).toBe(2);
    expect(status["projects"]).toBe(0);
    expect(status["decisions"]).toBe(1);
    expect(status["signingKeys"]).toBe(1);
    expect(status["loreserver"]).toMatchObject({ healthy: true });
    // The health check and the keys. The plaintext authorization listener that
    // was the third of these is gone, and nothing was ever pointed at it.
    expect((status["reach"] as { loopback: unknown[] }).loopback).toHaveLength(2);
  });

  it("says a loreserver that is not answering is not answering", async () => {
    // Nothing listens on the harness health port, and from outside the process
    // that supervises it a server which does not answer cannot be told from one
    // that is not running. See unusedPort for why the harness does not simply
    // point at the port loreserver ordinarily uses.
    const { ada } = await administered();

    const status = await ada.value(TEAM_METHODS.adminServerStatus);

    expect(status["loreserver"]).toMatchObject({ healthy: false });
  });

  it("says when it was worked out and how long an answer is kept", async () => {
    const { ada } = await administered();

    const status = await ada.value(TEAM_METHODS.adminServerStatus);

    expect(status["gatheredAt"]).toBeTypeOf("number");
    expect(status["gatheredAt"] as number).toBeLessThanOrEqual(Date.now());
    // Sent rather than assumed, so a panel deciding how often to ask reads this
    // number instead of guessing at one.
    expect(status["freshnessMs"]).toBe(STATUS_FRESHNESS_MS);
  });

  it("is worked out once for callers that ask at the same moment", async () => {
    const health = await healthCheck();
    const { ada } = await administered({ healthPort: health.port });

    const answers = await Promise.all([
      ada.value(TEAM_METHODS.adminServerStatus),
      ada.value(TEAM_METHODS.adminServerStatus),
      ada.value(TEAM_METHODS.adminServerStatus),
    ]);

    expect(health.asked()).toBe(1);
    expect(new Set(answers.map((answer) => answer["gatheredAt"])).size).toBe(1);
  });

  it("is not worked out again inside the time an answer is kept for", async () => {
    const health = await healthCheck();
    const { ada, bob, team } = await administered({ healthPort: health.port });
    setAdmin(team.database, "bob", true);

    const first = await ada.value(TEAM_METHODS.adminServerStatus);
    // Asked on a second session, so this is a fact about the server rather than
    // about one connection remembering something.
    const second = await bob.value(TEAM_METHODS.adminServerStatus);

    expect(health.asked()).toBe(1);
    expect(second["gatheredAt"]).toBe(first["gatheredAt"]);
  });

  it("works it out again once what it kept has gone stale", async () => {
    const health = await healthCheck();
    const team = await harness({ healthPort: health.port });

    const first = await serverStatus(team.service);
    const later = await serverStatus(team.service, first.gatheredAt + STATUS_FRESHNESS_MS);

    expect(health.asked()).toBe(2);
    expect(later.gatheredAt).toBeGreaterThanOrEqual(first.gatheredAt);
  });

  it("costs nothing at all while nobody is asking", async () => {
    // The whole of why this is no longer on a timer. A server that has been up
    // and unasked has made no health check and walked no store.
    const health = await healthCheck();
    await administered({ healthPort: health.port });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(health.asked()).toBe(0);
  });
});

/**
 * A server with an operator, somebody who is not one, and a third session of
 * the operator's watching the accounts.
 *
 * A watcher of its own rather than subscribing the session that does the work,
 * because what is being asserted is that everybody holding the topic is told —
 * a client hearing its own write back is the easy half.
 */
async function watchingAccounts(): Promise<{
  team: Harness;
  ada: Client;
  bob: Client;
  watcher: Client;
}> {
  const made = await administered();
  const watcher = await made.team.connect(made.team.tokenFor("ada"));
  await watcher.send("subscribe", { topic: TOPIC_ADMIN_USERS });
  return { ...made, watcher };
}

/** How long a test that hashes a real password is given. */
const HASHING = 20_000;

/** The account inside an answer that carries one. */
function answered(value: Record<string, unknown>): Record<string, unknown> {
  return value["user"] as Record<string, unknown>;
}

describe("making an account over the session", () => {
  it(
    "answers with the account it made, and says so on the accounts topic",
    async () => {
      const { ada, watcher, team } = await watchingAccounts();

      const made = answered(
        await ada.value(TEAM_METHODS.adminUsersCreate, {
          username: "cleo",
          password: "a password nobody guesses",
          displayName: "Cleo",
          email: "cleo@example.test",
        }),
      );

      // The record, not an acknowledgement: a panel updates the row it is
      // holding from this rather than re-reading the page to find out what it
      // just did.
      expect(made).toMatchObject({
        username: "cleo",
        displayName: "Cleo",
        email: "cleo@example.test",
        groups: ["member"],
        operator: false,
        disabled: false,
      });
      expect(findUser(team.database, "cleo")).toBeDefined();

      await watcher.until(() => watcher.events.length > 0);
      expect(watcher.events).toHaveLength(1);
      expect(watcher.events[0]?.topic).toBe(TOPIC_ADMIN_USERS);
      const event = watcher.events[0]?.payload as { kind: string; user: { username: string } };
      expect(event.kind).toBe("user-created");
      expect(event.user.username).toBe("cleo");
    },
    HASHING,
  );

  it(
    "puts one in the admin group when it is asked to",
    async () => {
      const { ada } = await administered();

      const made = answered(
        await ada.value(TEAM_METHODS.adminUsersCreate, {
          username: "cleo",
          password: "a password nobody guesses",
          operator: true,
        }),
      );

      expect(made["groups"]).toEqual([ADMIN_ROLE]);
      expect(made["operator"]).toBe(true);
    },
    HASHING,
  );

  it("refuses a name somebody on this server already has", async () => {
    const { ada } = await administered();

    const answer = await ada.call(TEAM_METHODS.adminUsersCreate, {
      username: "bob",
      password: "a password nobody guesses",
    });

    expect(answer.code).toBe("conflict");
  });

  it("refuses a name that could not be a username, and a password too short to store", async () => {
    const { ada } = await administered();

    // The sentences come from the one place that decides what a name and a
    // password may be, so a person retyping either is reading the same rule the
    // command line prints.
    const named = await ada.call(TEAM_METHODS.adminUsersCreate, {
      username: "not a username",
      password: "a password nobody guesses",
    });
    const weak = await ada.call(TEAM_METHODS.adminUsersCreate, {
      username: "cleo",
      password: "short",
    });

    expect(named.code).toBe("bad-params");
    expect(weak.code).toBe("bad-params");
  });

  it("refuses a call that named no password at all", async () => {
    const { ada } = await administered();

    expect((await ada.call(TEAM_METHODS.adminUsersCreate, { username: "cleo" })).code).toBe(
      "bad-params",
    );
  });

  it("refuses a display name longer than a token can carry, and stores nothing", async () => {
    const { ada, team } = await administered();

    const answer = await ada.call(TEAM_METHODS.adminUsersCreate, {
      username: "cleo",
      password: "a password nobody guesses",
      displayName: "n".repeat(DISPLAY_NAME_LIMIT + 1),
    });

    // The figure is the store's, so this refusal and the one `nlteam user
    // create --root` gives are the same rule. An account made with a name this
    // long would carry it in every token it was issued, and a token past what
    // an authorization header will hold is an account that cannot open a
    // connection at all.
    expect(answer.code).toBe("bad-params");
    expect(findUser(team.database, "cleo")).toBeUndefined();
    // And the same sentence, not merely the same rule. The frame reader in
    // front of this method would otherwise refuse first with a shorter one of
    // its own, and somebody comparing the two roads would find one server
    // giving two answers to one input.
    expect(answer.message).toBe(DISPLAY_NAME_REFUSAL);
  });

  it("refuses an email address longer than a token can carry, in the same words", async () => {
    const { ada, team } = await administered();

    const answer = await ada.call(TEAM_METHODS.adminUsersCreate, {
      username: "cleo",
      password: "a password nobody guesses",
      email: `${"a".repeat(EMAIL_LIMIT)}@example.com`,
    });

    expect(answer.code).toBe("bad-params");
    expect(answer.message).toBe(EMAIL_REFUSAL);
    expect(findUser(team.database, "cleo")).toBeUndefined();
  });

  it(
    "hands a repeated create back the account it made, and announces nothing again",
    async () => {
      const { ada, watcher, team } = await watchingAccounts();
      const first = answered(
        await ada.value(TEAM_METHODS.adminUsersCreate, {
          username: "cleo",
          password: "a password nobody guesses",
          clientId: "make-cleo",
        }),
      );
      await watcher.until(() => watcher.events.length > 0);

      // The same client id, replayed as after a socket that dropped between the
      // call and its answer: the account it already made, not a name-taken
      // refusal, which is what a plain retry would have been told.
      const second = answered(
        await ada.value(TEAM_METHODS.adminUsersCreate, {
          username: "cleo",
          password: "a password nobody guesses",
          clientId: "make-cleo",
        }),
      );

      expect(second["id"]).toBe(first["id"]);
      expect(listUsers(team.database).map((user) => user.username)).toEqual(["ada", "bob", "cleo"]);
      expect(watcher.events).toHaveLength(1);
    },
    HASHING,
  );
});

describe("changing an account over the session", () => {
  it("disables one, answers with it, and says so", async () => {
    const { ada, watcher, team } = await watchingAccounts();

    const changed = answered(await ada.value(TEAM_METHODS.adminUsersDisable, { username: "bob" }));

    expect(changed["disabled"]).toBe(true);
    expect(requireUser(team.database, "bob").disabledAt).toBeTypeOf("number");
    await watcher.until(() => watcher.events.length > 0);
    const event = watcher.events[0]?.payload as { kind: string; user: { disabled: boolean } };
    expect(event.kind).toBe("user-disabled");
    expect(event.user.disabled).toBe(true);
  });

  it("says nothing when the account is already disabled, and does not move the epoch", async () => {
    const { ada, watcher, team } = await watchingAccounts();
    await ada.value(TEAM_METHODS.adminUsersDisable, { username: "bob" });
    await watcher.until(() => watcher.events.length > 0);
    const epoch = requireUser(team.database, "bob").tokenEpoch;

    const again = answered(await ada.value(TEAM_METHODS.adminUsersDisable, { username: "bob" }));

    // Already disabled is the state that was asked for. Doing it again would not
    // be free — disabling bumps the epoch — and announcing it would make every
    // panel redraw a row that did not move.
    expect(again["disabled"]).toBe(true);
    expect(requireUser(team.database, "bob").tokenEpoch).toBe(epoch);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(watcher.events).toHaveLength(1);
  });

  it("enables one again, and says nothing about an account that was never disabled", async () => {
    const { ada, watcher, team } = await watchingAccounts();
    disableUser(team.database, "bob");

    const enabled = answered(await ada.value(TEAM_METHODS.adminUsersEnable, { username: "bob" }));
    await watcher.until(() => watcher.events.length > 0);
    await ada.value(TEAM_METHODS.adminUsersEnable, { username: "bob" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(enabled["disabled"]).toBe(false);
    expect(watcher.events).toHaveLength(1);
    expect(firstEventKind(watcher)).toBe("user-enabled");
  });

  it("grants administration, and says nothing granting it to an operator", async () => {
    const { ada, watcher } = await watchingAccounts();

    const granted = answered(
      await ada.value(TEAM_METHODS.adminUsersGrantAdmin, { username: "bob" }),
    );
    await watcher.until(() => watcher.events.length > 0);
    await ada.value(TEAM_METHODS.adminUsersGrantAdmin, { username: "bob" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(granted["operator"]).toBe(true);
    expect(granted["groups"]).toContain(ADMIN_ROLE);
    expect(watcher.events).toHaveLength(1);
    expect(firstEventKind(watcher)).toBe("user-granted-admin");
  });

  it("revokes it again", async () => {
    const { ada, watcher, team } = await watchingAccounts();
    setAdmin(team.database, "bob", true);

    const revoked = answered(
      await ada.value(TEAM_METHODS.adminUsersRevokeAdmin, { username: "bob" }),
    );

    expect(revoked["operator"]).toBe(false);
    await watcher.until(() => watcher.events.length > 0);
    expect(firstEventKind(watcher)).toBe("user-revoked-admin");
  });

  it("refuses every token an account holds, and answers with when that was", async () => {
    const { ada, watcher, team } = await watchingAccounts();
    const before = requireUser(team.database, "bob").tokenEpoch;

    const revoked = answered(
      await ada.value(TEAM_METHODS.adminUsersRevokeTokens, { username: "bob" }),
    );

    expect(revoked["tokensInvalidatedAt"]).toBeTypeOf("number");
    expect(requireUser(team.database, "bob").tokenEpoch).toBe(before + 1);
    await watcher.until(() => watcher.events.length > 0);
    expect(firstEventKind(watcher)).toBe("user-tokens-revoked");
  });

  it("does not refuse them a second time for one client id", async () => {
    // The sharpest of the repeats, because this write is the one that is never a
    // no-op on its own: the epoch moves every time it is called, and a second
    // one would refuse whatever had been minted in between.
    const { ada, watcher, team } = await watchingAccounts();
    await ada.value(TEAM_METHODS.adminUsersRevokeTokens, { username: "bob", clientId: "once" });
    await watcher.until(() => watcher.events.length > 0);
    const epoch = requireUser(team.database, "bob").tokenEpoch;

    await ada.value(TEAM_METHODS.adminUsersRevokeTokens, { username: "bob", clientId: "once" });

    expect(requireUser(team.database, "bob").tokenEpoch).toBe(epoch);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(watcher.events).toHaveLength(1);
  });

  it("keeps one client id apart from another, and from the same id on another method", async () => {
    const { ada, team } = await administered();
    await ada.value(TEAM_METHODS.adminUsersRevokeTokens, { username: "bob", clientId: "one" });
    const after = requireUser(team.database, "bob").tokenEpoch;

    // A different id is a different write and really happens.
    await ada.value(TEAM_METHODS.adminUsersRevokeTokens, { username: "bob", clientId: "two" });
    expect(requireUser(team.database, "bob").tokenEpoch).toBe(after + 1);

    // The same id on a different method is also a different write. A key that
    // left the method out would answer this one about the revoke.
    const disabled = answered(
      await ada.value(TEAM_METHODS.adminUsersDisable, { username: "bob", clientId: "one" }),
    );
    expect(disabled["disabled"]).toBe(true);
  });

  it("says there is no such account rather than inventing one", async () => {
    const { ada } = await administered();

    expect((await ada.call(TEAM_METHODS.adminUsersDisable, { username: "nobody" })).code).toBe(
      "not-found",
    );
  });
});

describe("deleting, locking and editing an account", () => {
  it("deletes an account, takes it off the list and keeps its name", async () => {
    const { ada, watcher, team } = await watchingAccounts();

    const answer = await ada.value(TEAM_METHODS.adminUsersDelete, { username: "bob" });

    expect(answer["deleted"]).toMatchObject({ username: "bob" });
    const bob = requireUser(team.database, "bob");
    expect(bob.deletedAt).toBeTypeOf("number");
    expect(bob.disabledAt).toBeTypeOf("number");
    expect(bob.groups).toEqual([]);
    await watcher.until(() => watcher.events.length > 0);
    expect(firstEventKind(watcher)).toBe("user-deleted");
    const listed = (await ada.value(TEAM_METHODS.adminUsersList, {}))["users"] as { username: string }[];
    expect(listed.map((user) => user.username)).not.toContain("bob");
    // Gone for every other change, and not to be brought back.
    expect((await ada.call(TEAM_METHODS.adminUsersEnable, { username: "bob" })).code).toBe("not-found");
  });

  it("will not delete the caller's own account", async () => {
    const { ada, team } = await administered();
    setAdmin(team.database, "bob", true);

    expect((await ada.call(TEAM_METHODS.adminUsersDelete, { username: "ada" })).code).toBe("refused");
  });

  it("locks an account for a while and unlocks it again", async () => {
    const { ada, watcher, team } = await watchingAccounts();

    const locked = answered(await ada.value(TEAM_METHODS.adminUsersLock, { username: "bob", minutes: 30 }));
    expect(locked["lockedUntil"]).toBeGreaterThan(Date.now() + 29 * 60_000);
    await watcher.until(() => watcher.events.length > 0);
    expect(firstEventKind(watcher)).toBe("user-locked");

    const unlocked = answered(await ada.value(TEAM_METHODS.adminUsersUnlock, { username: "bob" }));
    expect(unlocked["lockedUntil"]).toBeUndefined();
    expect(requireUser(team.database, "bob").lockedUntil).toBeUndefined();
    expect((await ada.call(TEAM_METHODS.adminUsersLock, { username: "bob", minutes: 0 })).code).toBe("bad-params");
  });

  it("changes another account's name and address", async () => {
    const { ada, team } = await administered();

    const changed = answered(
      await ada.value(TEAM_METHODS.adminUsersUpdate, { username: "bob", displayName: "Bob Li", email: "bob@example.com" }),
    );
    expect(changed).toMatchObject({ displayName: "Bob Li", email: "bob@example.com" });

    await ada.value(TEAM_METHODS.adminUsersUpdate, { username: "bob", email: "" });
    expect(requireUser(team.database, "bob").email).toBeUndefined();
    expect((await ada.call(TEAM_METHODS.adminUsersUpdate, { username: "bob", email: "not an address" })).code).toBe("bad-params");
  });
});

describe("the last operator of a server", () => {
  it("cannot be demoted over the protocol, and the refusal names the way back", async () => {
    // A management surface that lets a person lock themselves out with one click
    // is a trap. The way back is on the machine that holds the storage root, so
    // the refusal says which command it is.
    const { ada } = await administered();

    const answer = await ada.call(TEAM_METHODS.adminUsersRevokeAdmin, { username: "ada" });

    expect(answer.code).toBe("refused");
    expect((answer as { message: string }).message).toContain("nlteam user grant-admin ada");
  });

  it("cannot be disabled over the protocol either", async () => {
    // Disabling the only operator's account leaves exactly the same server:
    // one nobody can administer over this protocol. The rescue is a different
    // command, so that is the one named.
    const { ada } = await administered();

    const answer = await ada.call(TEAM_METHODS.adminUsersDisable, { username: "ada" });

    expect(answer.code).toBe("refused");
    expect((answer as { message: string }).message).toContain("nlteam user enable ada");
  });

  it("may be demoted once there is another who can sign in", async () => {
    const { ada, team } = await administered();
    setAdmin(team.database, "bob", true);

    expect((await ada.call(TEAM_METHODS.adminUsersRevokeAdmin, { username: "ada" })).code)
      .toBeUndefined();
  });

  it("is not made up of operators who cannot sign in", async () => {
    // Two accounts in the group and one of them disabled is one operator, not
    // two: a disabled account is refused a sign-in and every token it holds.
    const { ada, team } = await administered();
    setAdmin(team.database, "bob", true);
    disableUser(team.database, "bob");

    expect((await ada.call(TEAM_METHODS.adminUsersRevokeAdmin, { username: "ada" })).code).toBe(
      "refused",
    );
  });
});

describe("minting a token for somebody", () => {
  it("answers a token that account can open a session with", async () => {
    const { ada, team } = await administered();

    const minted = (await ada.value(TEAM_METHODS.adminTokensMint, { username: "bob" }))[
      "minted"
    ] as { username: string; expiresAt: number; token: string };

    expect(minted.username).toBe("bob");
    expect(minted.expiresAt).toBeGreaterThan(Date.now());
    // The whole point of the method: somebody who never told this server their
    // password is now signed in as themselves.
    const opened = await team.connect(minted.token);
    expect(opened.hello?.account.username).toBe("bob");
  });

  it("keeps nothing anywhere that would let the token be read a second time", async () => {
    const { ada, team } = await administered();

    const minted = (await ada.value(TEAM_METHODS.adminTokensMint, {
      username: "bob",
      clientId: "for-bob",
    }))["minted"] as { token: string };

    // The note of the write is the only record a mint leaves, and what it holds
    // is which account and until when. A token written down is a credential
    // sitting in a file that is worth stealing.
    const notes = team.database.prepare("SELECT account, method, answer FROM client_writes").all();
    expect(notes).toHaveLength(1);
    expect(JSON.stringify(notes)).not.toContain(minted.token);
  });

  it("answers a repeat with the mint that happened, and no token", async () => {
    const { ada } = await administered();
    const first = (await ada.value(TEAM_METHODS.adminTokensMint, {
      username: "bob",
      clientId: "for-bob",
    }))["minted"] as { expiresAt: number; token: string };

    const second = (await ada.value(TEAM_METHODS.adminTokensMint, {
      username: "bob",
      clientId: "for-bob",
    }))["minted"] as Record<string, unknown>;

    // Nothing was minted the second time, which is the point: a token nobody
    // received is a live credential nobody can account for. What comes back is
    // the mint that did happen, and no token, because this server kept none.
    expect(second["expiresAt"]).toBe(first.expiresAt);
    expect(second).not.toHaveProperty("token");
  });

  it("refuses to mint for an account that has been disabled", async () => {
    const { ada, team } = await administered();
    disableUser(team.database, "bob");

    expect((await ada.call(TEAM_METHODS.adminTokensMint, { username: "bob" })).code).toBe(
      "refused",
    );
  });

  it("says nothing on any topic: a mint changes no record anybody is watching", async () => {
    const { ada, watcher } = await watchingAccounts();

    await ada.value(TEAM_METHODS.adminTokensMint, { username: "bob" });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(watcher.events).toHaveLength(0);
  });
});

describe("changing a setting over the session", () => {
  /** An operator and a session of theirs watching the settings. */
  async function watchingSettings(): Promise<{ team: Harness; ada: Client; watcher: Client }> {
    const { team, ada } = await administered();
    const watcher = await team.connect(team.tokenFor("ada"));
    await watcher.send("subscribe", { topic: TOPIC_ADMIN_SETTINGS });
    return { team, ada, watcher };
  }

  it("answers with the row it changed, in the shape the list carries", async () => {
    const { ada, watcher } = await watchingSettings();

    const changed = (await ada.value(TEAM_METHODS.adminSettingsSet, {
      label: "sign-in token",
      value: "7 days",
    }))["setting"] as Record<string, unknown>;

    expect(changed).toMatchObject({
      group: "tokens",
      label: "sign-in token",
      value: "7 days",
      seconds: 7 * 24 * 60 * 60,
      editable: true,
    });
    await watcher.until(() => watcher.events.length > 0);
    const event = watcher.events[0]?.payload as { kind: string; setting: { value: string } };
    expect(event.kind).toBe("setting-changed");
    expect(event.setting.value).toBe("7 days");
  });

  it("takes the seconds a row carries as readily as the words it shows", async () => {
    // A row carries both, so that nobody has to take a duration apart in
    // whatever language it was written in. Either one is what somebody meant.
    const { ada } = await administered();

    const changed = (await ada.value(TEAM_METHODS.adminSettingsSet, {
      label: "repository token",
      value: "900",
    }))["setting"] as Record<string, unknown>;

    expect(changed["seconds"]).toBe(900);
  });

  it("says nothing when the value is the one that was already there", async () => {
    const { ada, watcher } = await watchingSettings();
    await ada.value(TEAM_METHODS.adminSettingsSet, { label: "name", value: "moonlit" });
    await watcher.until(() => watcher.events.length > 0);

    await ada.value(TEAM_METHODS.adminSettingsSet, { label: "name", value: "moonlit" });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(watcher.events).toHaveLength(1);
  });

  it("refuses a row this server has nowhere to write", async () => {
    // Shown and read-only: the identity settings are named on the command line
    // that started the server, so a value written here would be thrown away, and
    // something that looks like it worked is worse than something that refuses.
    const { ada } = await administered();

    const answer = await ada.call(TEAM_METHODS.adminSettingsSet, {
      label: "issuer",
      value: "somebody else",
    });

    expect(answer.code).toBe("refused");
  });

  it("says there is no such setting rather than making one", async () => {
    const { ada } = await administered();

    expect(
      (await ada.call(TEAM_METHODS.adminSettingsSet, { label: "colour", value: "blue" })).code,
    ).toBe("not-found");
  });

  it("refuses a value that is not a duration, and one outside what may be stored", async () => {
    const { ada } = await administered();

    expect(
      (await ada.call(TEAM_METHODS.adminSettingsSet, { label: "sign-in token", value: "whenever" }))
        .code,
    ).toBe("bad-params");
    expect(
      (await ada.call(TEAM_METHODS.adminSettingsSet, { label: "sign-in token", value: "1s" })).code,
    ).toBe("bad-params");
  });

  it("does not change it twice for one client id", async () => {
    const { ada } = await administered();
    await ada.value(TEAM_METHODS.adminSettingsSet, {
      label: "name",
      value: "moonlit",
      clientId: "name-it",
    });

    // The same id carrying a different value is still the same write. What comes
    // back is the row as it stands, which is what the write that happened left.
    const second = (await ada.value(TEAM_METHODS.adminSettingsSet, {
      label: "name",
      value: "something else",
      clientId: "name-it",
    }))["setting"] as Record<string, unknown>;

    expect(second["value"]).toBe("moonlit");
  });

  it("refuses a word that is not one of the ones a closed set holds", async () => {
    // Both of the settings whose value is a word rather than free text, because
    // a refusal that arrived as `internal` would reach the operator as "something
    // went wrong" with the sentence saying what the words are stripped off it.
    const { ada } = await administered();

    const collaboration = await ada.send("call", {
      method: TEAM_METHODS.adminSettingsSet,
      params: { label: "collaboration", value: "sometimes" },
    });
    const lineage = await ada.send("call", {
      method: TEAM_METHODS.adminSettingsSet,
      params: { label: "repeat publishes", value: "sometimes" },
    });

    expect(collaboration.code).toBe("bad-params");
    expect(collaboration.message).toContain("open or closed");
    expect(lineage.code).toBe("bad-params");
    expect(lineage.message).toContain("merge or refuse");
  });
});

/**
 * Every method under a capability a closed deployment does not have.
 *
 * Read off the method table rather than listed here, so that a method added to
 * any of the four is covered by these tests on the day it is written rather than
 * on the day somebody remembers this constant.
 */
const COORDINATION_METHODS = teamMethods()
  .filter((method) => COORDINATION_CAPABILITIES.includes(method.capability))
  .map((method) => method.name);

/** The methods a closed deployment keeps for its operators: what is on it, and what may go on it. */
const KEPT_FOR_OPERATORS = [
  TEAM_METHODS.projectsList,
  TEAM_METHODS.projectsGet,
  TEAM_METHODS.projectsHistory,
  TEAM_METHODS.projectsCreate,
  TEAM_METHODS.projectsForget,
  TEAM_METHODS.membersList,
];

describe("a server closed to collaboration", () => {
  /** The document `up` composes from that socket, without the listener around it. */
  function documentOf(team: Harness): DiscoveryDocument {
    return discoveryDocument({
      database: team.database,
      host: "127.0.0.1",
      auth: { required: true, url: "https://127.0.0.1:54080" },
      data: { url: "lore://127.0.0.1:41337" },
      // The socket's own function, which is what src/up.ts hands it. What a
      // client reads before it connects and what it is told after have to be one
      // answer rather than two that agree today.
      capabilities: team.socket.capabilities,
      authority: { sha256: "3D:38:9F:E6" },
      version: "0.0.0-test",
    });
  }

  /** Closed the way an operator closes one: over the protocol, on a running server. */
  async function closed(): Promise<{ team: Harness; ada: Client; bob: Client }> {
    // With somewhere to put a file down, so that `blobs` is a capability this
    // build would otherwise announce rather than one absent for want of a store.
    const administration = await administered({ blobs: true });
    await administration.ada.value(TEAM_METHODS.adminSettingsSet, {
      label: "collaboration",
      value: "closed",
    });
    return administration;
  }

  it("announces no coordination plane, before a client connects or after", async () => {
    const { team } = await closed();

    const document = documentOf(team);
    // A session opened after the setting changed, which is the one that is told
    // the truth. The two sessions already open were told something else, and the
    // test below is what happens when one of them acts on it.
    const fresh = await team.connect(team.tokenFor("bob"));

    for (const capability of COORDINATION_CAPABILITIES) {
      expect(document.capabilities).not.toContain(capability);
      expect(fresh.hello?.capabilities).not.toContain(capability);
    }
    // What a closed deployment still is: a socket that answers, and a server
    // that is administered.
    expect(document.capabilities).toContain("session");
    expect(fresh.hello?.capabilities).toContain("session");
    expect(fresh.hello?.capabilities).toContain("admin");
  });

  it("refuses every method under them, to an operator as readily as to anybody", async () => {
    const { ada, bob } = await closed();

    for (const method of COORDINATION_METHODS) {
      // Refused before the parameters are read, which is why a bare call is
      // enough: the gate is in front of the handler rather than inside it.
      expect((await ada.call(method)).code).toBe("refused");
      expect((await bob.call(method)).code).toBe("refused");
    }
    // Both of these sessions were opened while the deployment was still open and
    // were told a capability list that has since changed. They are refused all
    // the same: the list is advice and the gate is the authority.
    expect(ada.hello?.capabilities).toContain("live");
  });

  it("keeps what is on it, and what may go on it, to its operators", async () => {
    const { team, ada, bob } = await administered();
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: requireUser(team.database, "ada").id,
    });
    await ada.value(TEAM_METHODS.adminSettingsSet, { label: "collaboration", value: "closed" });

    for (const method of KEPT_FOR_OPERATORS) {
      expect((await bob.call(method, { project: project.id, name: "harbour" })).code).toBe(
        "refused",
      );
    }
    // Making one is refused as firmly as reading them, and that is the sharper
    // half: a closed server that let an ordinary account put a project on it
    // would be taking a write whose result the same account cannot then see.
    expect(listProjects(team.database)).toHaveLength(1);

    // An operator reads all of it exactly as before, because administering a
    // server includes knowing what is on it, and may still take one off.
    expect(await ada.value(TEAM_METHODS.projectsList)).toHaveProperty("projects");
    expect(await ada.value(TEAM_METHODS.projectsGet, { project: project.id })).toHaveProperty(
      "project",
    );
    expect(await ada.value(TEAM_METHODS.projectsHistory, { project: project.id })).toHaveProperty(
      "revisions",
    );
    expect(await ada.value(TEAM_METHODS.membersList)).toHaveProperty("members");
    await ada.value(TEAM_METHODS.projectsForget, { project: project.id });
    expect(listProjects(team.database)).toHaveLength(0);
  });

  it("serves an ordinary account its own account and the ping, and refuses everything else there is", async () => {
    // The rule used to name what was refused: the coordination plane, and
    // seven methods about what is on the server. Every method added since was
    // therefore served - discovery, asking to join, a project's documents,
    // its members, its to-dos - on a server its operators had closed.
    const { team, ada, bob } = await administered();
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "lighthouse",
      description: "",
      createdBy: requireUser(team.database, "ada").id,
    });
    await ada.value(TEAM_METHODS.adminSettingsSet, { label: "collaboration", value: "closed" });

    // Written out here rather than read from the server, so that adding to it is a decision somebody sees.
    const kept = new Set<string>([
      TEAM_METHODS.serverPing,
      TEAM_METHODS.accountPolicy,
      TEAM_METHODS.accountProfileGet,
      TEAM_METHODS.accountProfileUpdate,
      TEAM_METHODS.accountDevicesList,
      TEAM_METHODS.accountDevicesRevoke,
      TEAM_METHODS.accountTotpStatus,
      TEAM_METHODS.accountTotpBegin,
      TEAM_METHODS.accountTotpConfirm,
      TEAM_METHODS.accountTotpDisable,
      TEAM_METHODS.accountTotpRecovery,
      TEAM_METHODS.accountTokensList,
      TEAM_METHODS.accountTokensCreate,
      TEAM_METHODS.accountTokensRevoke,
      TEAM_METHODS.accountStudioConfig,
      TEAM_METHODS.accountStudioConfigDelete,
    ]);
    const served: string[] = [];
    for (const method of teamMethods().map((one) => one.name)) {
      const answer = await bob.call(method, { project: project.id });
      const shut = answer.code === "refused" && (answer.message ?? "").includes("closed to collaboration");
      if (!shut) served.push(method);
    }
    expect(served.sort()).toEqual([...kept].sort());

    // An operator is refused the coordination plane, as anybody is, and nothing else.
    const withheld: string[] = [];
    for (const method of teamMethods()) {
      if (COORDINATION_CAPABILITIES.includes(method.capability)) continue;
      // Reads only: this is asking what is refused, not changing the server under the test.
      if (!/\.(list|get|status|history|policy|key|locks|heatmap|discover|prefs|ping)$/.test(method.name)) continue;
      const answer = await ada.call(method.name, { project: project.id });
      if ((answer.message ?? "").includes("closed to collaboration")) withheld.push(method.name);
    }
    expect(withheld).toEqual([]);
  });

  it("says what happened, in a sentence the person refused can act on", async () => {
    const { bob } = await closed();

    const refusal = await bob.send("call", { method: TEAM_METHODS.projectsList });

    // The setting by name, because the person reading this either changes it or
    // asks the person who can - and neither is served by "refused".
    expect(refusal.message).toContain("server.collaboration");
    expect(refusal.message).toContain("closed to collaboration");
  });

  it("goes on being administered, which is how it is opened again", async () => {
    const { ada } = await closed();

    // Every read of the management family, on a deployment that has just had its
    // coordination plane taken away. None of it is that plane's.
    expect(await ada.value(TEAM_METHODS.adminUsersList)).toHaveProperty("users");
    expect(await ada.value(TEAM_METHODS.adminSettingsList)).toHaveProperty("settings");
    expect(await ada.value(TEAM_METHODS.adminKeysList)).toHaveProperty("keys");
    expect(await ada.value(TEAM_METHODS.adminAuditList)).toHaveProperty("decisions");
    expect(await ada.value(TEAM_METHODS.adminServerStatus)).toHaveProperty("gatheredAt");
  });

  it("is opened again on the session that closed it, with nothing restarted", async () => {
    const { team, ada, bob } = await closed();
    expect((await bob.call(TEAM_METHODS.projectsList)).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.threadsList)).code).toBe("refused");

    await ada.value(TEAM_METHODS.adminSettingsSet, { label: "collaboration", value: "open" });

    // The same process, the same sessions, no reconnection: the capability list
    // and the gate are both worked out when they are used, so a setting written
    // a moment ago is what the next call is judged by.
    expect(await bob.value(TEAM_METHODS.projectsList)).toHaveProperty("projects");
    expect((await bob.call(TEAM_METHODS.threadsList)).code).toBe("bad-params");
    const fresh = await team.connect(team.tokenFor("bob"));
    for (const capability of COORDINATION_CAPABILITIES) {
      expect(documentOf(team).capabilities).toContain(capability);
      expect(fresh.hello?.capabilities).toContain(capability);
    }
  });

  it("says it changed on the settings topic, like every other setting", async () => {
    const { team, ada } = await administered();
    const watcher = await team.connect(team.tokenFor("ada"));
    await watcher.send("subscribe", { topic: TOPIC_ADMIN_SETTINGS });

    await ada.value(TEAM_METHODS.adminSettingsSet, { label: "collaboration", value: "closed" });

    await watcher.until(() => watcher.events.length > 0);
    const event = watcher.events[0]?.payload as {
      kind: string;
      setting: { label: string; value: string };
    };
    expect(event.kind).toBe("setting-changed");
    expect(event.setting).toMatchObject({ label: "collaboration", value: "closed" });
  });
});

describe("rotating the signing keys over the session", () => {
  it("makes a key, signs with it, and answers with the whole list", async () => {
    const { team, ada } = await administered();
    const watcher = await team.connect(team.tokenFor("ada"));
    await watcher.send("subscribe", { topic: TOPIC_ADMIN_KEYS });
    const before = (await ada.value(TEAM_METHODS.adminKeysList))["keys"] as { kid: string }[];

    const after = (await ada.value(TEAM_METHODS.adminKeysRotate))["keys"] as {
      kid: string;
      serial: number;
      signing: boolean;
    }[];

    expect(after).toHaveLength(before.length + 1);
    // The whole list rather than the key that was made: the row for the key that
    // used to sign changed too, and a panel sent one row would be holding two
    // keys that both claim to.
    const signing = after.filter((key) => key.signing);
    expect(signing).toHaveLength(1);
    expect(signing[0]?.serial).toBe(Math.max(...after.map((key) => key.serial)));
    await watcher.until(() => watcher.events.length > 0);
    const event = watcher.events[0]?.payload as { kind: string; keys: unknown[] };
    expect(event.kind).toBe("keys-rotated");
    expect(event.keys).toHaveLength(after.length);
  });

  it("does not rotate twice for one client id", async () => {
    const { ada } = await administered();
    const first = (await ada.value(TEAM_METHODS.adminKeysRotate, { clientId: "once" }))["keys"] as
      unknown[];

    const second = (await ada.value(TEAM_METHODS.adminKeysRotate, { clientId: "once" }))["keys"] as
      unknown[];

    // A key file is written per rotation and never removed, so a repeat that
    // acted would leave this server holding one more key than anybody asked for.
    expect(second).toHaveLength(first.length);
  });

  it("answers and announces with the same count the list carries", async () => {
    const { team, ada } = await administered();
    const watcher = await team.connect(team.tokenFor("ada"));
    await watcher.send("subscribe", { topic: TOPIC_ADMIN_KEYS });

    const answer = await ada.value(TEAM_METHODS.adminKeysRotate);

    // A rotation hands back the list `admin.keys.list` would, bounded the same
    // way and with the same `total` beside it. A topic is not somewhere a cursor
    // can go either, so an announcement carrying more than the answer does would
    // be the bound going out by the front door and back in through the window.
    expect(answer["total"]).toBe(2);
    expect(await ada.value(TEAM_METHODS.adminKeysList)).toEqual(answer);
    await watcher.until(() => watcher.events.length > 0);
    expect(watcher.events[0]?.payload).toEqual({
      kind: "keys-rotated",
      keys: answer["keys"],
      total: answer["total"],
    });
  });
});

describe("retiring a signing key over the session", () => {
  /**
   * An operator holding a token the key that stays signed, and the `kid` of one
   * to retire.
   *
   * Every test below rotates before it connects, and that is not scenery.
   * Retiring a key refuses every token it signed, so an operator who signed in
   * before the rotation would be retiring their own session out from under the
   * call — which is exactly what retiring is for, and not what any of these are
   * about.
   */
  async function pastARotation(): Promise<{ team: Harness; ada: Client; retiring: string }> {
    const team = await harness();
    await account(team.database, "ada", { groups: [ADMIN_ROLE] });
    const retiring = team.keys.signingKey.kid;
    await team.keys.rotate();
    return { team, ada: await team.connect(team.tokenFor("ada")), retiring };
  }

  it("stops publishing the key, and answers with the list a rotation answers with", async () => {
    const { team, ada, retiring } = await pastARotation();
    const watcher = await team.connect(team.tokenFor("ada"));
    await watcher.send("subscribe", { topic: TOPIC_ADMIN_KEYS });

    const answer = await ada.value(TEAM_METHODS.adminKeysRetire, { kid: retiring });

    const keys = answer["keys"] as { kid: string; retired: boolean; signing: boolean }[];
    expect(keys.find((key) => key.kid === retiring)?.retired).toBe(true);
    // The file is kept rather than deleted, so a retirement moves no count: the
    // row stays on the list as retired instead of a key disappearing.
    expect(answer["total"]).toBe(2);
    expect(await ada.value(TEAM_METHODS.adminKeysList)).toEqual(answer);
    // The same topic and the same payload a rotation announces, so a client
    // watching the keys replaces what it holds without having to work out which
    // of the two it was told about.
    await watcher.until(() => watcher.events.length > 0);
    expect(watcher.events[0]?.payload).toEqual({
      kind: "key-retired",
      keys: answer["keys"],
      total: answer["total"],
    });
  });

  it("refuses a token the retired key signed, and takes the key out of the JWKS", async () => {
    const team = await harness();
    await account(team.database, "ada", { groups: [ADMIN_ROLE] });
    // Signed before the rotation, so it is one of the tokens this retirement is
    // meant to end.
    const ended = team.tokenFor("ada");
    const retiring = team.keys.signingKey.kid;
    await team.keys.rotate();
    const ada = await team.connect(team.tokenFor("ada"));

    await ada.value(TEAM_METHODS.adminKeysRetire, { kid: retiring });

    expect(await upgradeStatus(team.origin, TEAM_SOCKET_PATH, ended)).toBe(401);
    // And gone from the document loreserver verifies against, which is what
    // carries the refusal to the calls Team is never asked about.
    expect(team.keys.jwks().keys.map((key) => key.kid)).not.toContain(retiring);
  });

  it("refuses the key it signs with, and says to rotate first", async () => {
    const { team, ada } = await administered();

    const refusal = await ada.call(TEAM_METHODS.adminKeysRetire, {
      kid: team.keys.signingKey.kid,
    });

    // It would refuse the token this very call arrived on and leave nothing
    // able to sign a replacement, so the refusal names the command that makes
    // one rather than only saying no.
    expect(refusal.code).toBe("refused");
    expect(refusal.message).toContain("Rotate first");
    expect(team.keys.published).toHaveLength(1);
  });

  it("lets the last key that was only verifying go, which is what the verb is for", async () => {
    const { team, ada, retiring } = await pastARotation();

    const answer = await ada.value(TEAM_METHODS.adminKeysRetire, { kid: retiring });

    // Nothing but the key that signs is published now, so every token this
    // server issued before the rotation is refused and those people sign in
    // again. That is the act somebody performs about a key they believe has got
    // out, so there is no guard in front of it — the cost is said instead.
    expect((answer["keys"] as { retired: boolean }[]).filter((key) => !key.retired)).toHaveLength(
      1,
    );
    expect(team.keys.published.map((key) => key.kid)).toEqual([team.keys.signingKey.kid]);
  });

  it("says it has no such key rather than refusing one it has never held", async () => {
    const { ada } = await administered();

    const refusal = await ada.call(TEAM_METHODS.adminKeysRetire, { kid: "not-a-thumbprint" });

    expect(refusal.code).toBe("not-found");
  });

  it("retires once for one client id, whichever key the second call names", async () => {
    const team = await harness();
    await account(team.database, "ada", { groups: [ADMIN_ROLE] });
    const first = team.keys.signingKey.kid;
    await team.keys.rotate();
    const second = team.keys.signingKey.kid;
    await team.keys.rotate();
    const ada = await team.connect(team.tokenFor("ada"));

    await ada.value(TEAM_METHODS.adminKeysRetire, { kid: first, clientId: "once" });
    const again = await ada.value(TEAM_METHODS.adminKeysRetire, { kid: second, clientId: "once" });

    // A retry after a dropped socket is the same call arriving twice, and the
    // note is keyed by the client id rather than by the key named. So a repeat
    // ends nothing — where retiring `second` would have refused every token
    // this server issued between the two rotations, which nobody asked for.
    const keys = again["keys"] as { kid: string; retired: boolean }[];
    expect(keys.find((key) => key.kid === first)?.retired).toBe(true);
    expect(keys.find((key) => key.kid === second)?.retired).toBe(false);
  });
});

/** Every topic this server publishes about itself, named once. */
const MANAGEMENT_TOPICS = [
  TOPIC_ADMIN_USERS,
  TOPIC_ADMIN_SETTINGS,
  TOPIC_ADMIN_KEYS,
  TOPIC_ADMIN_REFUSALS,
];

describe("who may be told what this server is doing", () => {
  it("refuses a management topic to somebody who is not an operator", async () => {
    const { bob } = await administered();

    for (const topic of MANAGEMENT_TOPICS) {
      expect((await bob.send("subscribe", { topic })).code, topic).toBe("refused");
    }
  });

  it("lets an operator hold every one of them", async () => {
    const { ada } = await administered();

    for (const topic of MANAGEMENT_TOPICS) {
      const answer = await ada.send("subscribe", { topic });
      expect(answer.code, topic).toBeUndefined();
      expect(answer.seq, topic).toBeTypeOf("number");
    }
  });

  it("says a name under the prefix that nothing publishes on does not exist", async () => {
    // Existence before permission: somebody asking for a topic this server does
    // not have has a typo, and telling them they may not have it would send them
    // looking for a role instead.
    const { ada, bob } = await administered();

    expect((await ada.send("subscribe", { topic: "admin/nonsense" })).code).toBe("not-found");
    expect((await bob.send("subscribe", { topic: "admin/nonsense" })).code).toBe("not-found");
  });
});

describe("a refusal, as it reaches a session", () => {
  it("arrives on the topic named for refusals, with the decision that was made", async () => {
    // The authorization service pushes a refusal into this from the path that
    // answers every repository access - see tests/authservice.test.ts for the
    // half that decides which decisions go. What is asserted here is the other
    // half: that a session holding the topic is handed one.
    const { team, ada } = await administered();
    await ada.send("subscribe", { topic: TOPIC_ADMIN_REFUSALS });

    team.socket.hub.publish(TOPIC_ADMIN_REFUSALS, {
      kind: "decision-refused",
      decision: {
        id: 1,
        at: Date.now(),
        username: "unknown",
        resource: "harbour",
        allowed: false,
        detail: "expired",
      },
    });

    await ada.until(() => ada.events.length > 0);
    const event = ada.events[0]?.payload as { kind: string; decision: { detail: string } };
    expect(ada.events[0]?.topic).toBe(TOPIC_ADMIN_REFUSALS);
    expect(event.kind).toBe("decision-refused");
    expect(event.decision.detail).toBe("expired");
  });
});

describe("a management subscription and the operator who took it", () => {
  it("goes when the account stops being an operator, and says so on the topic", async () => {
    const { team, ada } = await administered();
    for (const topic of MANAGEMENT_TOPICS) {
      await ada.send("subscribe", { topic });
    }

    setAdmin(team.database, "ada", false);
    // Any call at all. Every one of them identifies its caller as it arrives, so
    // this is where a session that is doing anything finds out; a session saying
    // nothing is told within one revalidation interval instead.
    await ada.call(TEAM_METHODS.projectsList);

    await ada.until(() => ada.events.length >= MANAGEMENT_TOPICS.length);
    expect(ada.events.map((event) => event.topic).sort()).toEqual([...MANAGEMENT_TOPICS].sort());
    for (const event of ada.events) {
      const payload = event.payload as { kind: string; topic: string; why: string };
      expect(payload.kind).toBe("subscription-withdrawn");
      expect(payload.topic).toBe(event.topic);
      expect(payload.why).toContain("operator");
    }
  });

  it("stops being delivered to, while everything else it holds carries on", async () => {
    const { team, ada } = await administered();
    const project = createProject(team.database, {
      id: newProjectId(),
      name: "harbour",
      createdBy: requireUser(team.database, "ada").id,
    });
    await ada.send("subscribe", { topic: TOPIC_ADMIN_USERS });
    await ada.send("subscribe", { topic: projectTopic(project.id) });

    setAdmin(team.database, "ada", false);
    await ada.call(TEAM_METHODS.projectsList);
    await ada.until(() => ada.events.length > 0);

    team.socket.hub.publish(TOPIC_ADMIN_USERS, { kind: "user-created" });
    team.socket.hub.publish(projectTopic(project.id), {
      kind: "project-read",
      project: project.id,
    });

    // The project event arrives and the management one does not. A demotion is
    // no reason to stop telling somebody about the work they are still doing.
    await ada.until(() => ada.events.length > 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ada.events).toHaveLength(2);
    expect(ada.events[1]?.topic).toBe(projectTopic(project.id));
  });

  it("leaves the session open rather than closing it", async () => {
    const { team, ada } = await administered();
    await ada.send("subscribe", { topic: TOPIC_ADMIN_USERS });

    setAdmin(team.database, "ada", false);
    await ada.call(TEAM_METHODS.projectsList);
    await ada.until(() => ada.events.length > 0);

    expect(ada.byes).toEqual([]);
    expect(ada.closes).toEqual([]);
    // Still an account of this server, and still reaches every project on it.
    expect((await ada.call(TEAM_METHODS.projectsList)).code).toBeUndefined();
  });

  it("does not move the sequence for the operators who are still listening", async () => {
    // The topic did not change; one session stopped holding it. A sequence that
    // moved would tell every other panel to re-read a list nothing touched.
    const { team, ada, bob } = await administered();
    setAdmin(team.database, "bob", true);
    const held = await bob.send("subscribe", { topic: TOPIC_ADMIN_USERS });
    await ada.send("subscribe", { topic: TOPIC_ADMIN_USERS });

    setAdmin(team.database, "ada", false);
    await ada.call(TEAM_METHODS.projectsList);
    await ada.until(() => ada.events.length > 0);

    const again = await bob.send("subscribe", { topic: TOPIC_ADMIN_USERS });
    expect(again.seq).toBe(held.seq);
    expect(bob.events).toEqual([]);
  });

  it("takes nothing from an operator who is still one", async () => {
    const { ada } = await administered();
    await ada.send("subscribe", { topic: TOPIC_ADMIN_USERS });

    await ada.call(TEAM_METHODS.projectsList);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(ada.events).toEqual([]);
  });
});

describe("a team project's documents, with this server as their authority", () => {
  const STORY = "00000000-0000-4000-8000-000000000001";
  const SCENE = "00000000-0000-4000-8000-000000000102";
  const STAMP = "2026-11-14T00:00:00.000Z";

  function storyDocument(): object {
    return {
      schemaVersion: 31,
      id: STORY,
      name: "Story",
      entrySceneId: SCENE,
      chapters: [{ id: "c1", name: "Chapter 1", sceneIds: [SCENE], meta: { createdAt: STAMP, updatedAt: STAMP } }],
      scenes: {
        [SCENE]: {
          id: SCENE,
          name: "Scene 1",
          runtimeName: "scene_1",
          description: "",
          rootBlockIds: [],
          blocks: {},
          meta: { createdAt: STAMP, updatedAt: STAMP },
        },
      },
      meta: { createdAt: STAMP, updatedAt: STAMP },
    };
  }

  async function withDocuments() {
    const commits: string[] = [];
    let authorities: ProjectAuthorities | undefined;
    const two = await withTwo();
    authorities = new ProjectAuthorities({
      database: two.team.database,
      open: async () => ({
        files: new Map<string, unknown>([[`editor/story/stories/${STORY}/storydoc.json`, storyDocument()]]),
        unreadable: [],
      }),
      openAt: async () => undefined,
      commit: async (_project, _files, message) => {
        commits.push(message);
        return { revision: `rev-${commits.length}` };
      },
      publish: (projectId, event) => {
        two.team.socket.hub.publish(projectDocTopic(projectId), event);
      },
    });
    (two.team.service as { authorities?: ProjectAuthorities }).authorities = authorities;
    return { ...two, commits };
  }

  const insertRow = (project: string, id: string) => ({
    project,
    clientId: `client-${id}`,
    document: { doc: "story", storyId: STORY },
    op: {
      op: "insert-block",
      sceneId: SCENE,
      block: {
        id,
        kind: "nodeAction",
        parentId: null,
        childrenIds: [],
        payload: { action: "narration", text: { textId: `t-${id}`, role: "narration", value: id } },
      },
      target: { parentId: null },
    },
  });

  const KERNEL = ProjectAuthority.kernelVersion;
  /** Agree this server's kernel for the project on this connection, as a Studio that follows it does. */
  const follow = (client: { value: (method: string, params?: unknown) => Promise<Record<string, unknown>> }, project: string) =>
    client.value(TEAM_METHODS.docHead, { project, kernel: KERNEL });

  it("applies an edit and publishes it to everybody following the project, the asker included", async () => {
    const { ada, bob, project, team } = await withDocuments();
    setProjectMember(team.database, { projectId: project, userId: requireUser(team.database, "bob").id, role: "editor" });
    for (const client of [ada, bob]) {
      expect((await client.send("subscribe", { topic: projectDocTopic(project) })).code).toBeUndefined();
    }

    const head = await follow(ada, project);
    expect(head).toMatchObject({ seq: 0, mayEdit: true, kernel: KERNEL, compatible: true });
    await follow(bob, project);

    const answer = await bob.value(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    expect(answer).toMatchObject({ kind: "effect", effect: { seq: 1, by: "bob" } });

    for (const client of [ada, bob]) {
      await client.until(() => client.events.some((event) => event.topic === projectDocTopic(project)));
      expect(client.events.find((event) => event.topic === projectDocTopic(project))?.payload).toMatchObject({
        kind: "doc-effect",
        effect: { seq: 1 },
      });
    }

    const page = await ada.value(TEAM_METHODS.docEffects, { project, after: 0 });
    expect((page["effects"] as { seq: number }[]).map((effect) => effect.seq)).toEqual([1]);
  });

  it("reads the files of a saved version through a reader that needs to be itself", async () => {
    const { ada, project, team } = await withDocuments();
    // A class, as the server's own reader is: its method is no use taken off it.
    class Reader {
      readonly path = `editor/story/stories/${STORY}/storydoc.json`;
      get(): undefined {
        return undefined;
      }
      async revisionFiles<T>(_project: string, revision: string, use: (tree: never) => Promise<T>): Promise<T | undefined> {
        const { path } = this;
        return use({
          revision,
          files: [{ path, size: 5 }],
          read: async (asked: string) => (asked === path ? Buffer.from("story") : undefined),
        } as never);
      }
    }
    (team.service as { readings?: unknown }).readings = new Reader();

    // A revision as the store names one; anything shorter is refused before a reader is asked.
    const saved = "5d048680dc3efddd";
    const listed = await ada.value(TEAM_METHODS.docFiles, { project, revision: saved });
    expect(listed).toMatchObject({ revision: saved, files: [{ path: new Reader().path, size: 5 }] });
    const one = await ada.value(TEAM_METHODS.docFiles, { project, revision: saved, path: new Reader().path });
    expect(Buffer.from(one["chunk"] as string, "base64").toString()).toBe("story");
  });

  it("refuses a client that does not say which kernel it applies edits with, and tells it nothing", async () => {
    const { ada, bob, project, team } = await withDocuments();
    setProjectMember(team.database, { projectId: project, userId: requireUser(team.database, "bob").id, role: "editor" });
    await follow(ada, project);
    await ada.send("subscribe", { topic: projectDocTopic(project) });
    await bob.send("subscribe", { topic: projectDocTopic(project) });

    // A Studio from before the question: refused, which it takes as being offline.
    const head = await bob.call(TEAM_METHODS.docHead, { project });
    expect(head.code).toBe("refused");
    expect(head.message).toMatch(new RegExp(`kernel ${KERNEL}`));
    for (const [method, params] of [
      [TEAM_METHODS.docIntent, insertRow(project, "r0")],
      [TEAM_METHODS.docEffects, { project, after: 0 }],
      [TEAM_METHODS.docBase, { project }],
      [TEAM_METHODS.docFile, { project, path: "editor/save-schema.json" }],
    ] as const) {
      const refused = await bob.call(method, params);
      expect(refused.code, method).toBe("refused");
      expect(refused.message).toMatch(/kernel/);
    }

    // Somebody else's edit is not told to it either.
    await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    await ada.until(() => ada.events.some((event) => event.topic === projectDocTopic(project)));
    await bob.value(TEAM_METHODS.serverPing, {});
    expect(bob.events.filter((event) => event.topic === projectDocTopic(project))).toEqual([]);
    expect((await bob.call(TEAM_METHODS.docHead, { project, kernel: "4" })).code).toBe("bad-params");
  });

  it("answers a client on another kernel without agreeing anything, and takes back what it agreed before", async () => {
    const { ada, bob, project, team } = await withDocuments();
    setProjectMember(team.database, { projectId: project, userId: requireUser(team.database, "bob").id, role: "editor" });
    await follow(ada, project);
    await bob.send("subscribe", { topic: projectDocTopic(project) });

    await follow(bob, project);
    expect(await bob.value(TEAM_METHODS.docIntent, insertRow(project, "r1"))).toMatchObject({ kind: "effect" });
    await bob.until(() => bob.events.some((event) => event.topic === projectDocTopic(project)));

    const other = await bob.value(TEAM_METHODS.docHead, { project, kernel: KERNEL + 1 });
    expect(other).toMatchObject({ kernel: KERNEL, compatible: false, seq: 1 });
    expect((await bob.call(TEAM_METHODS.docIntent, insertRow(project, "r2"))).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.docEffects, { project, after: 0 })).code).toBe("refused");

    const told = bob.events.length;
    await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r3"));
    await bob.value(TEAM_METHODS.serverPing, {});
    expect(bob.events.slice(told).filter((event) => event.topic === projectDocTopic(project))).toEqual([]);

    // Back on this server's kernel, it reads what it missed from the log.
    expect(await follow(bob, project)).toMatchObject({ compatible: true, seq: 2 });
    const page = await bob.value(TEAM_METHODS.docEffects, { project, after: 1 });
    expect((page["effects"] as { seq: number }[]).map((effect) => effect.seq)).toEqual([2]);
  });

  it("binds the agreement to the connection, so a reconnected client asks again before anything", async () => {
    const { ada, project, team } = await withDocuments();
    const first = await follow(ada, project);
    expect(first["session"]).toBe(ada.hello?.session);

    // The same account on a new socket - a reconnect - agreed nothing yet.
    const again = await team.connect(team.tokenFor("ada"));
    await again.send("subscribe", { topic: projectDocTopic(project) });
    expect((await again.call(TEAM_METHODS.docIntent, insertRow(project, "r1"))).code).toBe("refused");
    await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r2"));
    await again.value(TEAM_METHODS.serverPing, {});
    expect(again.events.filter((event) => event.topic === projectDocTopic(project))).toEqual([]);

    const second = await follow(again, project);
    expect(second["session"]).toBe(again.hello?.session);
    expect(second["session"]).not.toBe(first["session"]);
    expect(await again.value(TEAM_METHODS.docIntent, insertRow(project, "r3"))).toMatchObject({ kind: "effect", effect: { seq: 2 } });
  });

  it("refuses an edit that names the prototype, before anything is applied, stored or told", async () => {
    // The kernel looks a record up by the id an edit names, and on a plain
    // object the id `__proto__` finds `Object.prototype`: this edit used to
    // rename "that scene", which is to say every object in the process, and
    // was then stored and sent to every Studio on the project.
    const { ada, bob, project, team } = await withDocuments();
    await follow(ada, project);
    await follow(bob, project);
    await bob.send("subscribe", { topic: projectDocTopic(project) });
    const before = Object.getOwnPropertyNames(Object.prototype);
    const document = { doc: "story", storyId: STORY };

    // Sent as text, the way a client that means it would: an object literal
    // here would set a prototype rather than carry a key.
    for (const [index, op] of [
      '{"op":"rename-scene","sceneId":"__proto__","name":"polluted"}',
      '{"op":"update-scene","sceneId":"x","fields":{"__proto__":{"polluted":true}}}',
      '{"op":"update-scene","sceneId":"x","fields":{"constructor":{"polluted":true}}}',
      '{"op":"update-scene","sceneId":"x","fields":{"prototype":{"polluted":true}}}',
    ].entries()) {
      const refused = await ada.call(TEAM_METHODS.docIntent, {
        project,
        clientId: `poison-${index}`,
        document,
        op: JSON.parse(op) as unknown,
      });
      expect(refused.code).toBe("bad-params");
    }

    expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(before);
    expect(({} as { name?: unknown }).name).toBeUndefined();
    expect(team.database.prepare("SELECT COUNT(*) AS n FROM doc_effects").get()).toEqual({ n: 0 });
    await bob.value(TEAM_METHODS.serverPing, {});
    expect(bob.events.filter((event) => event.topic === projectDocTopic(project))).toEqual([]);
    // An honest edit still lands, with the first seq.
    expect(await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r1"))).toMatchObject({ kind: "effect", effect: { seq: 1 } });
  });

  it("refuses an edit whose list names one row over and over, or more rows than an edit holds", async () => {
    // A selection is a set. The kernel's work on a list is the whole of a row's
    // subtree, twice, for every id in it, and that walk is quadratic - so a
    // list of one big row repeated was an hour of this server answering nobody.
    const { ada, project, team } = await withDocuments();
    await follow(ada, project);
    await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    const move = (clientId: string, blockIds: string[]) => ({
      project,
      clientId,
      document: { doc: "story", storyId: STORY },
      op: { op: "move-blocks", sceneId: SCENE, moves: [{ blockIds, target: { parentId: null } }] },
    });

    const repeated = await ada.call(TEAM_METHODS.docIntent, move("twice", ["r1", "r1"]));
    expect(repeated.code).toBe("bad-params");
    const crowded = await ada.call(TEAM_METHODS.docIntent, move("crowd", Array.from({ length: 3000 }, (_, index) => `x${index}`)));
    expect(crowded.code).toBe("bad-params");
    expect(team.database.prepare("SELECT COUNT(*) AS n FROM doc_effects").get()).toEqual({ n: 1 });

    // The same row once is a move like any other.
    expect(await ada.value(TEAM_METHODS.docIntent, move("once", ["r1"]))).toMatchObject({ kind: "effect" });
  });

  it("lets a reviewer follow the project and refuses their edits", async () => {
    const { bob, project, team } = await withDocuments();
    setProjectMember(team.database, { projectId: project, userId: requireUser(team.database, "bob").id, role: "reviewer" });
    expect(await follow(bob, project)).toMatchObject({ mayEdit: false });
    const refused = await bob.call(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    expect(refused.code).toBe("refused");
  });

  it("keeps an editor to the areas an owner gave them", async () => {
    const { bob, project, team } = await withDocuments();
    const bobId = requireUser(team.database, "bob").id;
    setProjectMember(team.database, { projectId: project, userId: bobId, role: "editor", areas: ["characters"] });
    expect(await follow(bob, project)).toMatchObject({
      mayEdit: true,
      areas: ["characters"],
    });

    // The story is not theirs to change, and neither is the game's configuration.
    const story = await bob.call(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    expect(story.code).toBe("refused");
    expect(story.message).toMatch(/story/);
    const config = await bob.call(TEAM_METHODS.docIntent, {
      project,
      clientId: "client-config",
      document: { doc: "file", path: "project.json" },
      op: { op: "put", value: {} },
    });
    expect(config.code).toBe("refused");
    expect(config.message).toMatch(/config/);

    // Restoring a version changes every area at once.
    const restore = await bob.call(TEAM_METHODS.docRestore, { project, revision: "rev-1" });
    expect(restore.code).toBe("refused");

    // Given the story back, the same edit goes through.
    setProjectMember(team.database, { projectId: project, userId: bobId, role: "editor", areas: ["story", "characters"] });
    expect(await bob.value(TEAM_METHODS.docIntent, insertRow(project, "r1"))).toMatchObject({ kind: "effect" });
  });

  it("refuses an edit to an asset somebody else holds, and lets it through once they let go", async () => {
    const { ada, bob, project, team } = await withDocuments();
    setProjectMember(team.database, { projectId: project, userId: requireUser(team.database, "bob").id, role: "editor" });
    await follow(ada, project);
    await follow(bob, project);
    const editAsset = {
      project,
      clientId: "client-asset",
      document: { doc: "assets", assetType: "image" },
      op: { op: "update-asset", assetId: "bg-1", patch: { name: "Harbour" } },
    };
    expect(await ada.value(TEAM_METHODS.assetsLock, { project, asset: "bg-1", minutes: 30 })).toMatchObject({ lock: { holder: "ada" } });
    expect(await bob.value(TEAM_METHODS.assetsLocks, { project })).toMatchObject({ locks: [{ asset: "bg-1", holder: "ada" }] });
    const refused = await bob.call(TEAM_METHODS.docIntent, editAsset);
    expect(refused.code).toBe("refused");
    expect(refused.message).toMatch(/holds asset bg-1/);
    // A story edit touches no asset, and goes through.
    expect(await bob.value(TEAM_METHODS.docIntent, insertRow(project, "r1"))).toMatchObject({ kind: "effect" });
    // The holder is not kept out of their own asset.
    expect((await ada.call(TEAM_METHODS.docIntent, { ...editAsset, clientId: "client-asset-ada" })).message ?? "").not.toMatch(/holds asset/);

    expect((await bob.call(TEAM_METHODS.assetsUnlock, { project, asset: "bg-1" })).code).toBe("refused");
    await ada.value(TEAM_METHODS.assetsUnlock, { project, asset: "bg-1" });
    expect((await bob.call(TEAM_METHODS.docIntent, { ...editAsset, clientId: "client-asset-2" })).message ?? "").not.toMatch(/holds asset/);
  });

  it("saves a version on request, with the label an author gave it", async () => {
    const { ada, project, commits } = await withDocuments();
    await follow(ada, project);
    await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    const saved = await ada.value(TEAM_METHODS.docSnapshot, { project, label: "Demo 1" });
    expect(saved).toEqual({ revision: "rev-1", seq: 1 });
    expect(commits[0]).toMatch(/^Demo 1\n/);
  });

  it("takes a whole file and hands back what the project holds now", async () => {
    const { ada, project } = await withDocuments();
    await follow(ada, project);
    const answer = await ada.value(TEAM_METHODS.docIntent, {
      project,
      clientId: "file-1",
      document: { doc: "file", path: "editor/save-schema.json" },
      op: { op: "put-file", content: { encoding: "utf8", data: "{\"slots\":3}" } },
      basedOn: 0,
    });
    expect(answer).toMatchObject({ kind: "effect", effect: { seq: 1 } });
    const now = await ada.value(TEAM_METHODS.docFile, { project, path: "editor/save-schema.json" });
    expect(now).toMatchObject({ seq: 1, size: 11, offset: 0 });
    expect(Buffer.from(now["chunk"] as string, "base64").toString("utf8")).toBe("{\"slots\":3}");
    expect(await ada.value(TEAM_METHODS.docFile, { project, path: "editor/transform-presets.json" })).toEqual({
      seq: 1,
      path: "editor/transform-presets.json",
      absent: true,
    });
  });

  it("refuses a second spelling of a file the project has, and still writes and removes the file as it is spelt", async () => {
    // Two files to this server and one to every Studio on Windows or macOS. The second put lands on
    // the first file there, and a Studio that finds one file where it was told of two sends the
    // difference back as deletions - for everybody following the project.
    const { ada, project } = await withDocuments();
    await follow(ada, project);
    const put = (path: string, clientId: string, content: unknown = { encoding: "utf8", data: "x" }) => ({
      project,
      clientId,
      document: { doc: "file", path },
      op: { op: "put-file", content },
    });
    expect(await ada.value(TEAM_METHODS.docIntent, put("scripts/intro.ts", "spelt-1"))).toMatchObject({ kind: "effect", effect: { seq: 1 } });

    for (const [index, path] of ["Scripts/Intro.ts", "scripts/INTRO.ts", "scripts/intro.TS"].entries()) {
      const answer = await ada.call(TEAM_METHODS.docIntent, put(path, `respelt-${index}`));
      expect({ path, code: answer.code }).toEqual({ path, code: "conflict" });
      expect(answer.message).toMatch(/another spelling/);
      expect(answer.message).not.toContain(path);
    }
    expect(await ada.value(TEAM_METHODS.docHead, { project, kernel: KERNEL })).toMatchObject({ seq: 1 });

    // As the project spells it, the file is written again and removed like any other.
    expect(await ada.value(TEAM_METHODS.docIntent, put("scripts/intro.ts", "spelt-2", { encoding: "utf8", data: "y" }))).toMatchObject({ kind: "effect", effect: { seq: 2 } });
    expect(await ada.value(TEAM_METHODS.docIntent, put("scripts/intro.ts", "spelt-3", null))).toMatchObject({ kind: "effect", effect: { seq: 3 } });
    // And with it gone, the other spelling names no file but its own.
    expect(await ada.value(TEAM_METHODS.docIntent, put("Scripts/Intro.ts", "respelt-after"))).toMatchObject({ kind: "effect", effect: { seq: 4 } });
  });

  it("refuses a whole file at a path a disk reads as something else, or cannot hold at all", async () => {
    // The kernel asks about the letters as written. A disk that ignores case
    // reads .GIT as .git and Editor/ui/uidoc.json as the interface document,
    // and Windows will not make NUL.txt or a name ending in a dot - and a
    // version that cannot be written is every later version failing with it.
    const { ada, project, team } = await withDocuments();
    await follow(ada, project);
    const put = (path: unknown, content: unknown = { encoding: "utf8", data: "x" }) => ({
      project,
      clientId: `file-${String(path)}`,
      document: { doc: "file", path },
      op: { op: "put-file", content },
      basedOn: 0,
    });

    for (const path of [
      ".GIT/config",
      "a/.Lore/x",
      ".nlstudio./layout.json",
      "NUL.txt",
      "a/com1",
      "a:b.txt",
      "notes.",
      "notes.txt ",
      "a/b\nc.txt",
      "Editor/ui/uidoc.json",
      "editor/Story/index.json",
      "Assets/content/ab/12/cd34",
      "Dist/game.exe",
      42,
    ]) {
      const refused = await ada.call(TEAM_METHODS.docIntent, put(path));
      expect({ path, code: refused.code }).toEqual({ path, code: "bad-params" });
      // What was sent is not read back to whoever sent it.
      expect(refused.message).not.toContain(String(path));
    }
    expect(team.database.prepare("SELECT COUNT(*) AS n FROM doc_effects").get()).toEqual({ n: 0 });

    // A file where the project has a folder, and a file under what is a file.
    await ada.value(TEAM_METHODS.docIntent, put("editor/save-schema.json"));
    expect((await ada.call(TEAM_METHODS.docIntent, put("editor"))).code).toBe("conflict");
    expect((await ada.call(TEAM_METHODS.docIntent, put("EDITOR/Story"))).code).toBe("conflict");
    expect((await ada.call(TEAM_METHODS.docIntent, put("editor/save-schema.json/more.txt"))).code).toBe("conflict");
    expect(team.database.prepare("SELECT COUNT(*) AS n FROM doc_effects").get()).toEqual({ n: 1 });

    // Names an author gives a file are all still names, and taking a file away
    // is never refused for what it is called: that is how a bad one leaves.
    for (const path of ["README.md", "scripts/Main.ts", "docs/第一章 草稿.txt", "editor/save-schema.json", "icon (2).png"]) {
      expect({ path, code: (await ada.call(TEAM_METHODS.docIntent, put(path, { encoding: "utf8", data: "y" }))).code }).toEqual({ path, code: undefined });
    }
    expect((await ada.call(TEAM_METHODS.docIntent, put("NUL.txt", null))).code).toBeUndefined();
  });

  it("refuses a whole file whose transfer says anything but its id, its digest and its size", async () => {
    // The kernel hands a transfer back with the file's path in front of it, so
    // a path written into the transfer was the one the bytes were written at:
    // an edit held to the rules for icon.png, and bytes in the repository's own
    // folder.
    const { ada, project, team } = await withDocuments();
    await follow(ada, project);
    const digest = "b".repeat(64);
    const put = (clientId: string, blob: Record<string, unknown>) => ({
      project,
      clientId,
      document: { doc: "file", path: "icon.png" },
      op: { op: "put-file", content: { blob } },
      basedOn: 0,
    });

    const planted = await ada.call(TEAM_METHODS.docIntent, put("planted", { transferId: "t1", digest, size: 3, path: ".lore/hooks/post-sync" }));
    expect(planted.code).toBe("bad-params");
    expect(planted.message).not.toContain(".lore");
    expect((await ada.call(TEAM_METHODS.docIntent, put("extra", { transferId: "t1", digest, size: 3, replace: false }))).code).toBe("bad-params");
    expect(team.database.prepare("SELECT COUNT(*) AS n FROM doc_effects").get()).toEqual({ n: 0 });

    // What Studio sends is those three, and it lands.
    expect(await ada.value(TEAM_METHODS.docIntent, put("honest", { transferId: "t1", digest, size: 3 }))).toMatchObject({ kind: "effect" });
  });

  it("refuses an asset made or replaced with no well-formed word about its bytes", async () => {
    // The kernel reads `bytes.from` of every asset such an edit names, each
    // time the project is opened, and throws where there is none: one edit
    // like this in the log was a project nobody could open again.
    const { ada, project, team } = await withDocuments();
    await follow(ada, project);
    const asset = "ab12cd34-0000-4000-8000-000000000001";
    const digest = "b".repeat(64);
    const part = { path: null, transferId: "t1", size: 3, digest };
    const send = (clientId: string, op: Record<string, unknown>) => ada.call(TEAM_METHODS.docIntent, {
      project,
      clientId,
      document: { doc: "assets", assetType: "image" },
      op: { assetType: "image", ...op },
      basedOn: 0,
    });
    const create = (bytes?: unknown, record: unknown = { id: asset, name: "bg" }) => ({
      op: "create-assets",
      creates: [{ record, ...(bytes === undefined ? {} : { bytes }) }],
    });

    const malformed: Array<Record<string, unknown>> = [
      create(),
      create(null),
      create("transfer"),
      create({}),
      create({ from: "transfer" }),
      create({ from: "transfer", parts: "t1" }),
      create({ from: "transfer", parts: [null] }),
      create({ from: "transfer", parts: [{ ...part, transferId: 7 }] }),
      create({ from: "transfer", parts: [{ ...part, size: -1 }] }),
      create({ from: "transfer", parts: [{ ...part, size: "3" }] }),
      create({ from: "transfer", parts: [{ ...part, digest: undefined }] }),
      create({ from: "transfer", parts: [{ ...part, path: 5 }] }),
      create({ from: "transfer", parts: [{ transferId: "t1", size: 3, digest }] }),
      // A source that is none of the three there are, and another asset that is not named.
      create({ from: "elsewhere" }),
      create({ from: "asset" }),
      create({ from: "transfer", parts: [part] }, null),
      { op: "create-assets", creates: "all of them" },
      { op: "create-assets", creates: [null] },
      { op: "replace-asset-content", assetId: asset, record: { id: asset } },
      { op: "replace-asset-content", assetId: asset, record: { id: asset }, bytes: { from: "transfer", parts: [{ ...part, size: 1.5 }] } },
    ];
    for (const [index, op] of malformed.entries()) {
      expect({ index, code: (await send(`bad-${index}`, op)).code }).toEqual({ index, code: "bad-params" });
    }
    expect(team.database.prepare("SELECT COUNT(*) AS n FROM doc_effects").get()).toEqual({ n: 0 });

    // What Studio sends lands: bytes on their way as a transfer, and bytes another asset already has.
    expect((await send("good-1", create({ from: "transfer", parts: [part, { ...part, transferId: "t2", path: "textures/skin.png" }] }))).code).toBeUndefined();
    expect((await send("good-2", create({ from: "asset", assetId: asset }, { id: "cd34ef56-0000-4000-8000-000000000002", name: "copy" }))).code).toBeUndefined();
    expect(team.database.prepare("SELECT COUNT(*) AS n FROM doc_effects").get()).toEqual({ n: 2 });
  });

  it("reads a saved version's file only once it knows the path is one it serves, and the file one it hands out", async () => {
    // The file was read whole into memory first and the path asked about
    // afterwards, for every chunk of 512 KiB: any member of a project could
    // have this server read any file of any version - a film, the repository's
    // ignore file - as often as they cared to ask.
    const { ada, project, team } = await withDocuments();
    const reads: string[] = [];
    const asked: string[] = [];
    const files = [
      { path: "editor/save-schema.json", size: 11 },
      { path: "cutscenes/film.bin", size: 33 * 1024 * 1024 },
      { path: ".loreignore", size: 4 },
      { path: "editor/story-comments.json", size: 2 },
    ];
    (team.service as { readings?: unknown }).readings = {
      revisionFiles: async (_project: string, revision: string, use: (tree: unknown) => Promise<unknown>) => {
        asked.push(revision);
        return use({
          revision: "abcdef0123456789",
          files,
          read: async (path: string) => {
            reads.push(path);
            return files.some((file) => file.path === path) ? Buffer.from("{\"slots\":3}") : undefined;
          },
          close: async () => undefined,
        });
      },
    };
    const revision = "abcdef0123456789";

    // A path this method does not serve is not read to find that out.
    for (const path of [".loreignore", "editor/story-comments.json", "../outside", "a//b", "nowhere.txt"]) {
      const refused = await ada.call(TEAM_METHODS.docFiles, { project, revision, path });
      expect({ path, code: refused.code }).toEqual({ path, code: "not-found" });
    }
    expect(reads).toEqual([]);

    // Nor is a file larger than this server hands out, which the list already gave the size of.
    const large = await ada.call(TEAM_METHODS.docFiles, { project, revision, path: "cutscenes/film.bin" });
    expect(large.code).toBe("refused");
    expect(reads).toEqual([]);

    // A revision is an id or `head`; anything else is not handed to the reader at all.
    asked.length = 0;
    for (const wrong of ["../../etc", "abc", "rev 1", "a".repeat(129), "head/../x"]) {
      expect({ wrong, code: (await ada.call(TEAM_METHODS.docFiles, { project, revision: wrong })).code }).toEqual({ wrong, code: "bad-params" });
    }
    expect(asked).toEqual([]);

    // What it serves, it serves as before: the list, and a file a chunk at a time.
    const listed = await ada.value(TEAM_METHODS.docFiles, { project, revision: "head" });
    expect((listed["files"] as { path: string }[]).map((file) => file.path)).toEqual(["editor/save-schema.json", "cutscenes/film.bin"]);
    const file = await ada.value(TEAM_METHODS.docFiles, { project, revision, path: "editor/save-schema.json" });
    expect(file).toMatchObject({ revision, path: "editor/save-schema.json", size: 11, offset: 0 });
    expect(Buffer.from(file["chunk"] as string, "base64").toString("utf8")).toBe("{\"slots\":3}");
    expect(reads).toEqual(["editor/save-schema.json"]);
  });

  it("hides the capability from a server holding no authorities", async () => {
    const { ada, project } = await withTwo();
    expect(ada.hello?.capabilities).not.toContain("documents");
    expect((await ada.call(TEAM_METHODS.docHead, { project })).code).toBe("unavailable");
  });

  it("counts each person's edits as one stretch of work, and keeps who a saved version is down to", async () => {
    const { ada, bob, project, team } = await withDocuments();
    setProjectMember(team.database, { projectId: project, userId: requireUser(team.database, "bob").id, role: "editor" });
    await follow(ada, project);
    await follow(bob, project);
    await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r2"));
    await bob.value(TEAM_METHODS.docIntent, insertRow(project, "r3"));
    // A resend lands once and is counted once.
    await bob.value(TEAM_METHODS.docIntent, insertRow(project, "r3"));
    await ada.value(TEAM_METHODS.docSnapshot, { project, label: "Demo 1" });

    const rows = team.database
      .prepare("SELECT kind, account_id, count, summary FROM activity WHERE project_id = ? ORDER BY id")
      .all(project) as Array<{ kind: string; account_id: string; count: number; summary: string | null }>;
    const adaId = requireUser(team.database, "ada").id;
    const bobId = requireUser(team.database, "bob").id;
    expect(rows).toEqual([
      { kind: "edit", account_id: adaId, count: 2, summary: null },
      { kind: "edit", account_id: bobId, count: 1, summary: null },
      { kind: "version", account_id: adaId, count: 1, summary: "Demo 1" },
    ]);
    const version = versionsOf(team.database, project, ["rev-1"]).get("rev-1");
    expect(version).toMatchObject({ label: "Demo 1", auto: false, savedBy: "ada", seq: 3 });
    expect([...(version?.participants ?? [])].sort()).toEqual(["ada", "bob"]);

    const page = await ada.value(TEAM_METHODS.activityList, { project });
    expect((page["activity"] as Array<{ kind: string; count?: number }>).find((row) => row.kind === "edit" && row.count === 2)).toBeDefined();
  });

  it("marks a version the server saved on its own as automatic, and makes no news of it", async () => {
    const { ada, project, team } = await withDocuments();
    await follow(ada, project);
    await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    const authorities = (team.service as { authorities?: ProjectAuthorities }).authorities!;
    await authorities.snapshot(project);
    expect(versionsOf(team.database, project, ["rev-1"]).get("rev-1")).toMatchObject({ auto: true, participants: ["ada"] });
    expect(team.database.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'version'").get()).toEqual({ n: 0 });
  });

  it("posts a saved version to a project's webhook, and nothing for an automatic one", async () => {
    const posted: string[] = [];
    setWebhookFetch(async (_url, init) => {
      posted.push(init.body);
      return { status: 204 };
    });
    try {
      const { ada, project, team } = await withDocuments();
      await ada.value(TEAM_METHODS.projectsWebhooksCreate, { project, url: "https://hooks.example.com/x", events: ["version", "commit"] });
      await follow(ada, project);
      await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r1"));
      await (team.service as { authorities?: ProjectAuthorities }).authorities!.snapshot(project);
      await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r2"));
      await ada.value(TEAM_METHODS.docSnapshot, { project, label: "Demo 2" });
      await vi.waitFor(() => expect(posted).toHaveLength(1));
      expect(JSON.parse(posted[0] ?? "{}")).toMatchObject({ event: "version", actor: "ada", ref: "rev-2" });
      expect(posted[0]).toContain("Demo 2");
    } finally {
      setWebhookFetch(undefined);
    }
  });

  it("lets an owner keep saving and restoring to owners, and change the description but not the name", async () => {
    const { ada, bob, project, team } = await withDocuments();
    setProjectMember(team.database, { projectId: project, userId: requireUser(team.database, "bob").id, role: "editor" });
    expect((await bob.call(TEAM_METHODS.projectsUpdate, { project, saveRole: "owner" })).code).toBe("refused");
    const updated = await ada.value(TEAM_METHODS.projectsUpdate, { project, description: "a lighthouse", saveRole: "owner", restoreRole: "owner" });
    expect(updated["project"]).toMatchObject({ description: "a lighthouse", saveRole: "owner", restoreRole: "owner" });
    expect((await ada.call(TEAM_METHODS.projectsUpdate, { project, name: "beacon" })).code).toBe("bad-params");

    await follow(bob, project);
    await bob.value(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    expect((await bob.call(TEAM_METHODS.docSnapshot, { project })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.docRestore, { project, revision: "rev-1" })).code).toBe("refused");
    expect(await ada.value(TEAM_METHODS.docSnapshot, { project })).toMatchObject({ revision: "rev-1" });
  });

  it("gives a project's webhooks to its owners and nobody else", async () => {
    const { ada, bob, project, team } = await withDocuments();
    setProjectMember(team.database, { projectId: project, userId: requireUser(team.database, "bob").id, role: "editor" });
    expect((await bob.call(TEAM_METHODS.projectsWebhooksCreate, { project, url: "https://hooks.example.com/x", events: ["version"] })).code).toBe("refused");
    const made = await ada.value(TEAM_METHODS.projectsWebhooksCreate, { project, url: "https://hooks.example.com/x", events: ["version"], format: "discord" });
    const id = (made["webhook"] as { id: string; project?: string }).id;
    expect(made["webhook"]).toMatchObject({ project });
    expect(typeof made["secret"]).toBe("string");
    expect((await ada.value(TEAM_METHODS.projectsWebhooksList, { project }))["webhooks"]).toHaveLength(1);
    expect((await bob.call(TEAM_METHODS.projectsWebhooksDelete, { webhook: id })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.projectsWebhooksList, { project })).code).toBe("refused");
    await ada.value(TEAM_METHODS.projectsWebhooksDelete, { webhook: id });
    expect((await ada.value(TEAM_METHODS.projectsWebhooksList, { project }))["webhooks"]).toHaveLength(0);
  });

  it("keeps making projects to the operators when the server says so", async () => {
    const { bob, team } = await withTwo();
    setProjectCreators(team.database, "admins");
    expect((await bob.call(TEAM_METHODS.projectsCreate, { name: "skiff" })).code).toBe("refused");
    expect((await bob.value(TEAM_METHODS.projectsList))["mayCreate"]).toBe(false);
  });

  it("lets the accounts an operator named make projects when the server keeps it to them", async () => {
    const { ada, bob, team } = await withTwo();
    await account(team.database, "root", { groups: [ADMIN_ROLE] });
    const root = await team.connect(team.tokenFor("root"));
    setProjectCreators(team.database, "creators");
    expect((await bob.call(TEAM_METHODS.projectsCreate, { name: "skiff" })).code).toBe("refused");

    // Only an operator hands the permission out.
    expect((await ada.call(TEAM_METHODS.adminUsersSetCreator, { username: "bob", creator: true })).code).toBe("refused");
    const granted = await root.value(TEAM_METHODS.adminUsersSetCreator, { username: "bob", creator: true });
    expect((granted["user"] as { groups: string[] }).groups).toContain("project-creator");
    expect((await bob.value(TEAM_METHODS.projectsList))["mayCreate"]).toBe(true);
    // Past the gate: this harness has no repository to make it in, which is a different answer.
    expect((await bob.call(TEAM_METHODS.projectsCreate, { name: "skiff" })).code).toBe("unavailable");
    expect((await ada.call(TEAM_METHODS.projectsCreate, { name: "dinghy" })).code).toBe("refused");

    await root.value(TEAM_METHODS.adminUsersSetCreator, { username: "bob", creator: false });
    expect((await bob.call(TEAM_METHODS.projectsCreate, { name: "raft" })).code).toBe("refused");
  });

  it("keeps removing projects to the operators when the server says so", async () => {
    const { ada, project, team } = await withTwo();
    await account(team.database, "root", { groups: [ADMIN_ROLE] });
    const root = await team.connect(team.tokenFor("root"));
    setProjectDeleters(team.database, "admins");
    const refused = await ada.call(TEAM_METHODS.projectsForget, { project });
    expect(refused.code).toBe("refused");
    expect(refused.message).toMatch(/operators/);
    expect(await root.value(TEAM_METHODS.projectsForget, { project })).toEqual({});
  });

  it("tells an operator how each project's log and versions stand", async () => {
    const { ada, bob, project, team } = await withDocuments();
    await account(team.database, "root", { groups: [ADMIN_ROLE] });
    const root = await team.connect(team.tokenFor("root"));
    await follow(ada, project);
    await ada.value(TEAM_METHODS.docIntent, insertRow(project, "r1"));
    expect((await bob.call(TEAM_METHODS.adminDocumentsStatus)).code).toBe("refused");
    const status = await root.value(TEAM_METHODS.adminDocumentsStatus);
    expect(status).toMatchObject({ held: true, retainDays: 30 });
    expect((status["projects"] as unknown[])[0]).toMatchObject({ project, loaded: true, seq: 1, savedSeq: 0, logRows: 1, versions: 0 });
  });
});

describe("how far away the server is", () => {
  it("answers server.ping at once with its clock, echoing what the caller sent", async () => {
    const { ada } = await withTwo();
    const before = Date.now();
    const answer = await ada.value(TEAM_METHODS.serverPing, { sent: 1234 });
    expect(answer["sent"]).toBe(1234);
    expect(answer["at"] as number).toBeGreaterThanOrEqual(before);
    expect(Object.keys(await ada.value(TEAM_METHODS.serverPing))).toEqual(["at"]);
    expect((await ada.call(TEAM_METHODS.serverPing, { sent: "soon" })).code).toBe("bad-params");
  });
});

describe("permission templates and asking for access", () => {
  it("lets an owner grant a member by template, and refuses one it does not know", async () => {
    const { ada, project } = await withTwo();
    const set = await ada.value(TEAM_METHODS.projectsMembersSet, { project, username: "bob", template: "writer" });
    expect(set["member"]).toMatchObject({ username: "bob", role: "editor", areas: ["story", "characters"] });
    // An editor template naming no areas widens a narrower list rather than keeping it.
    const widened = await ada.value(TEAM_METHODS.projectsMembersSet, { project, username: "bob", template: "editor" });
    expect((widened["member"] as { areas?: unknown }).areas).toBeUndefined();
    expect((await ada.call(TEAM_METHODS.projectsMembersSet, { project, username: "bob", template: "wizard" })).code).toBe("bad-params");
    expect(
      (await ada.call(TEAM_METHODS.projectsMembersSet, { project, username: "bob", template: "viewer", role: "editor" })).code,
    ).toBe("bad-params");
  });

  it("names every template's grant exactly once", () => {
    for (const template of TEAM_PERMISSION_TEMPLATES) {
      expect(teamTemplateOf(template.role, "areas" in template ? template.areas : undefined)?.id).toBe(template.id);
    }
    expect(teamTemplateOf("editor", ["story"])).toBeUndefined();
    expect(teamTemplateOf("editor", [...TEAM_PROJECT_AREAS])?.id).toBe("editor");
  });

  it("gives others what project.default_access says, in new accounts and new projects", async () => {
    const { project, team } = await withTwo();
    setProjectAccess(team.database, "viewer");
    await account(team.database, "vic");
    const vic = requireUser(team.database, "vic").id;
    expect(team.database.prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ?").get(project, vic)).toEqual({ role: "viewer" });
    setProjectAccess(team.database, "none");
    await account(team.database, "nell");
    const nell = requireUser(team.database, "nell").id;
    expect(team.database.prepare("SELECT role FROM project_members WHERE user_id = ?").all(nell)).toEqual([]);
    // A project made now starts with its maker alone.
    team.database.prepare("DELETE FROM project_members WHERE project_id = ?").run(project);
    seedProjectMembers(team.database, project, requireUser(team.database, "ada").id);
    const roles = team.database.prepare("SELECT user_id, role FROM project_members WHERE project_id = ?").all(project);
    expect(roles).toEqual([{ user_id: requireUser(team.database, "ada").id, role: "owner" }]);
    expect(() => setProjectAccess(team.database, "everyone")).toThrow();
  });

  it("offers a newcomer the projects there are to join, and no row that is not one yet or any longer", async () => {
    // Every row of the table was offered, by id, name and description: a
    // package still being imported, which is nobody's project until it
    // finishes, and a project its owners had archived.
    const { ada, project, team } = await withTwo();
    setProjectAccess(team.database, "none");
    const adaId = requireUser(team.database, "ada").id;
    const shelved = createProject(team.database, { id: newProjectId(), name: "shelved", description: "last year's", createdBy: adaId });
    team.database.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(1, shelved.id);
    const arriving = createProject(team.database, {
      id: newProjectId(),
      name: "arriving",
      description: "",
      createdBy: adaId,
      clientId: `${IMPORT_PREFIX}one`,
    });
    await account(team.database, "nora");
    const nora = await team.connect(team.tokenFor("nora"));

    expect((await nora.value(TEAM_METHODS.projectsDiscover))["projects"]).toEqual([{ id: project, name: "lighthouse" }]);
    void ada;
    void arriving;
  });

  it("says of a project's requests, to somebody outside it, what it says of a project that is not there", async () => {
    // The list narrowed to a project answered empty for one that exists and
    // not-found for one that does not, by id or by name, to any account.
    const { ada, project, team } = await withTwo();
    setProjectAccess(team.database, "none");
    const adaId = requireUser(team.database, "ada").id;
    const shelved = createProject(team.database, { id: newProjectId(), name: "shelved", description: "", createdBy: adaId });
    team.database.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(1, shelved.id);
    await account(team.database, "nora");
    const nora = await team.connect(team.tokenFor("nora"));

    const nothing = await nora.call(TEAM_METHODS.accessRequestsList, { project: newProjectId() });
    expect(nothing.code).toBe("not-found");
    for (const reference of [project, "lighthouse", shelved.id, "shelved"]) {
      const answer = await nora.call(TEAM_METHODS.accessRequestsList, { project: reference });
      expect({ reference, code: answer.code, message: answer.message }).toEqual({ reference, code: "not-found", message: nothing.message });
    }
    // Having asked to join does not make the project one she can ask about: her own request is in her own list.
    await nora.value(TEAM_METHODS.accessRequestsCreate, { project });
    expect((await nora.call(TEAM_METHODS.accessRequestsList, { project })).code).toBe("not-found");
    expect((await nora.value(TEAM_METHODS.accessRequestsList))["mine"]).toHaveLength(1);
    // Its owner is still answered.
    expect(((await ada.value(TEAM_METHODS.accessRequestsList, { project }))["toDecide"] as unknown[]).length).toBe(1);
  });

  it("lets an account ask about a project a few times an hour, and tells it to wait after that", async () => {
    // Each ask replaces the last and tells the project's owners and every
    // operator again, on their topics and in their notifications: unbounded,
    // any account could keep all of them busy for as long as it liked.
    const { ada, project, team } = await withTwo();
    setProjectAccess(team.database, "none");
    await account(team.database, "nora");
    const nora = await team.connect(team.tokenFor("nora"));
    await ada.send("subscribe", { topic: TOPIC_PROJECTS });

    for (let asks = 0; asks < ACCESS_ASKS_PER_HOUR; asks += 1) {
      await nora.value(TEAM_METHODS.accessRequestsCreate, { project, message: `asking ${asks}` });
    }
    const refused = await nora.call(TEAM_METHODS.accessRequestsCreate, { project, message: "and again" });
    expect(refused.code).toBe("refused");
    expect(refused.message).toMatch(/wait \d+ minutes?/);

    // Nothing was written and nobody was told for the one that was refused.
    await ada.value(TEAM_METHODS.serverPing, {});
    expect(ada.events.filter((event) => (event.payload as { kind?: string }).kind === "access-request")).toHaveLength(ACCESS_ASKS_PER_HOUR);
    const mine = (await nora.value(TEAM_METHODS.accessRequestsList))["mine"] as { message?: string }[];
    expect(mine.map((request) => request.message)).toEqual([`asking ${ACCESS_ASKS_PER_HOUR - 1}`]);
    // An ask that was refused for what it asked did not count towards the bound, and neither does withdrawing.
    expect((await ada.call(TEAM_METHODS.accessRequestsCreate, { project })).code).toBe("conflict");
  });

  it("lets a newcomer find a project, ask to join it, and be let in by its owner", async () => {
    const { ada, project, team } = await withTwo();
    setProjectAccess(team.database, "none");
    await account(team.database, "nora");
    const nora = await team.connect(team.tokenFor("nora"));
    await nora.send("subscribe", { topic: TOPIC_PROJECTS });
    await ada.send("subscribe", { topic: `account:${requireUser(team.database, "ada").id}/notifications` });

    const found = (await nora.value(TEAM_METHODS.projectsDiscover))["projects"] as { id: string; name: string }[];
    expect(found).toEqual([{ id: project, name: "lighthouse" }]);
    // A member is not offered what it is already in.
    expect((await ada.value(TEAM_METHODS.projectsDiscover))["projects"]).toEqual([]);

    const asked = await nora.value(TEAM_METHODS.accessRequestsCreate, { project, template: "translator", message: "I speak Japanese" });
    expect(asked["request"]).toMatchObject({
      kind: "project",
      project,
      projectName: "lighthouse",
      requester: "nora",
      role: "editor",
      areas: ["localization"],
      template: "translator",
      status: "pending",
    });
    const id = (asked["request"] as { id: number }).id;
    // Asking again replaces the first question rather than adding a second.
    const again = await nora.value(TEAM_METHODS.accessRequestsCreate, { project, template: "writer" });
    expect((again["request"] as { id: number }).id).toBe(id);

    await ada.until(() => ada.events.some((event) => (event.payload as { kind?: string }).kind === "notification"));
    const listed = await ada.value(TEAM_METHODS.accessRequestsList);
    expect((listed["toDecide"] as { id: number; template: string }[]).map((r) => [r.id, r.template])).toEqual([[id, "writer"]]);
    expect((await nora.value(TEAM_METHODS.accessRequestsList))["mine"]).toHaveLength(1);

    // Bob is an editor, not an owner, and decides nothing.
    const bob = await team.connect(team.tokenFor("bob"));
    expect((await bob.value(TEAM_METHODS.accessRequestsList))["toDecide"]).toEqual([]);
    // Asked about the project he is in, he is told as much: it is there, and none of it is his to decide.
    expect(await bob.value(TEAM_METHODS.accessRequestsList, { project })).toEqual({ mine: [], toDecide: [] });
    expect(((await ada.value(TEAM_METHODS.accessRequestsList, { project }))["toDecide"] as unknown[]).length).toBe(1);
    expect((await bob.call(TEAM_METHODS.accessRequestsDecide, { id, approve: true })).code).toBe("not-found");

    const decided = await ada.value(TEAM_METHODS.accessRequestsDecide, { id, approve: true, note: "welcome" });
    expect(decided["request"]).toMatchObject({ status: "approved", decidedBy: "ada", note: "welcome", grantedRole: "editor", grantedAreas: ["story", "characters"] });
    expect(editableAreas(team.database, project, requireUser(team.database, "nora"))).toEqual(["story", "characters"]);
    expect((await ada.call(TEAM_METHODS.accessRequestsDecide, { id, approve: false })).code).toBe("conflict");

    await nora.until(() => nora.events.some((event) => (event.payload as { kind?: string }).kind === "project-access-changed"));
    expect(nora.events.map((event) => (event.payload as { kind: string }).kind)).toContain("access-request");
    expect(((await nora.value(TEAM_METHODS.projectsList))["projects"] as unknown[]).length).toBe(1);
    const notes = (await nora.value(TEAM_METHODS.notificationsList))["notifications"] as { kind: string; project?: string }[];
    expect(notes[0]).toMatchObject({ kind: "access-decided", project });
  });

  it("lets an owner grant something other than what was asked, or say no", async () => {
    const { ada, bob, project } = await withTwo();
    await ada.value(TEAM_METHODS.projectsMembersSet, { project, username: "bob", role: "viewer" });
    const asked = await bob.value(TEAM_METHODS.accessRequestsCreate, { project, role: "owner" });
    const id = (asked["request"] as { id: number }).id;
    expect(asked["request"]).toMatchObject({ currentRole: "viewer", role: "owner" });
    const decided = await ada.value(TEAM_METHODS.accessRequestsDecide, { id, approve: true, template: "reviewer" });
    expect(decided["request"]).toMatchObject({ status: "approved", grantedRole: "reviewer" });

    const second = await bob.value(TEAM_METHODS.accessRequestsCreate, { project, role: "editor", areas: ["assets"] });
    const denied = await ada.value(TEAM_METHODS.accessRequestsDecide, { id: (second["request"] as { id: number }).id, approve: false, note: "not now" });
    expect(denied["request"]).toMatchObject({ status: "denied", note: "not now" });
    expect((await bob.value(TEAM_METHODS.projectsMembersList, { project }))["role"]).toBe("reviewer");
  });

  it("refuses asking for what one already has, and lets the asker withdraw", async () => {
    const { ada, bob, project, team } = await withTwo();
    expect((await ada.call(TEAM_METHODS.accessRequestsCreate, { project, role: "editor" })).code).toBe("conflict");
    expect((await bob.call(TEAM_METHODS.accessRequestsCreate, { project, role: "reviewer" })).code).toBe("conflict");
    await ada.value(TEAM_METHODS.projectsMembersSet, { project, username: "bob", template: "writer" });
    expect((await bob.call(TEAM_METHODS.accessRequestsCreate, { project, role: "editor", areas: ["story"] })).code).toBe("conflict");
    expect((await bob.call(TEAM_METHODS.accessRequestsCreate, { project, role: "editor", areas: [] })).code).toBe("bad-params");
    const asked = await bob.value(TEAM_METHODS.accessRequestsCreate, { project, role: "editor", areas: ["story", "ui"] });
    const id = (asked["request"] as { id: number }).id;
    expect((await ada.call(TEAM_METHODS.accessRequestsWithdraw, { id })).code).toBe("refused");
    expect(await bob.value(TEAM_METHODS.accessRequestsWithdraw, { id })).toMatchObject({ request: { status: "withdrawn" } });
    expect((await ada.value(TEAM_METHODS.accessRequestsList))["toDecide"]).toEqual([]);
    expect((await ada.value(TEAM_METHODS.accessRequestsList, { all: true }))["toDecide"]).toHaveLength(1);
    expect((await bob.call(TEAM_METHODS.accessRequestsCreate, { project: "nowhere", role: "viewer" })).code).toBe("not-found");
    void team;
  });

  it("lets somebody ask the operators to make projects, where the server keeps it to the creators", async () => {
    const { ada, bob, team } = await withTwo();
    await account(team.database, "root", { groups: [ADMIN_ROLE] });
    const root = await team.connect(team.tokenFor("root"));
    // Everybody may already.
    expect((await bob.call(TEAM_METHODS.accessRequestsCreate, { kind: "creator" })).code).toBe("conflict");
    setProjectCreators(team.database, "admins");
    expect((await bob.call(TEAM_METHODS.accessRequestsCreate, { kind: "creator" })).code).toBe("refused");
    setProjectCreators(team.database, "creators");

    const asked = await bob.value(TEAM_METHODS.accessRequestsCreate, { kind: "creator", message: "a side project" });
    const id = (asked["request"] as { id: number }).id;
    expect((await ada.value(TEAM_METHODS.accessRequestsList))["toDecide"]).toEqual([]);
    expect((await ada.call(TEAM_METHODS.accessRequestsDecide, { id, approve: true })).code).toBe("not-found");
    expect(((await root.value(TEAM_METHODS.accessRequestsList))["toDecide"] as unknown[]).length).toBe(1);
    await root.value(TEAM_METHODS.accessRequestsDecide, { id, approve: true });
    expect((await bob.value(TEAM_METHODS.projectsList))["mayCreate"]).toBe(true);
    expect((await bob.call(TEAM_METHODS.accessRequestsCreate, { kind: "creator" })).code).toBe("conflict");
  });
});

describe("account policies", () => {
  it("fixes what a template says, keeps the account from changing it, and lets it go when cleared", async () => {
    const { ada, bob } = await administered();

    const saved = await ada.value(TEAM_METHODS.adminPoliciesSave, {
      name: "contractors",
      policy: { displayName: { value: "Contractor" }, digest: { value: "daily" }, apiTokens: "off", studioConfig: "read" },
    });
    const template = saved["template"] as { id: string; accounts: number };
    expect(template.accounts).toBe(0);
    await ada.value(TEAM_METHODS.adminUsersPolicySet, { username: "bob", template: template.id });

    const view = await bob.value(TEAM_METHODS.accountPolicy);
    expect(view["template"]).toEqual({ id: template.id, name: "contractors" });
    expect((view["policy"] as Record<string, unknown>)["apiTokens"]).toBe("off");

    // Written onto the account, then held there.
    expect(((await bob.value(TEAM_METHODS.accountProfileGet))["profile"] as Record<string, unknown>)["displayName"]).toBe("Contractor");
    expect((await bob.call(TEAM_METHODS.accountProfileUpdate, { displayName: "Bobby" })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.accountProfileUpdate, { displayName: "Contractor" })).code).toBeUndefined();
    expect((await bob.call(TEAM_METHODS.notificationsPrefsSet, { digest: "weekly" })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.accountTokensCreate, { name: "ci" })).code).toBe("refused");
    expect((await bob.value(TEAM_METHODS.accountStudioConfig))["access"]).toBe("read");

    const listed = await ada.value(TEAM_METHODS.adminUsersList);
    const row = (listed["users"] as { username: string; policy?: { templateName?: string } }[]).find((user) => user.username === "bob");
    expect(row?.policy?.templateName).toBe("contractors");

    // Deleting the template leaves bob with its settings as his own.
    await ada.value(TEAM_METHODS.adminPoliciesDelete, { id: template.id });
    const after = await ada.value(TEAM_METHODS.adminUsersPolicy, { username: "bob" });
    expect(after["template"]).toBeUndefined();
    expect(after["custom"]).toBe(true);
    expect((after["policy"] as Record<string, unknown>)["apiTokens"]).toBe("off");

    await ada.value(TEAM_METHODS.adminUsersPolicySet, { username: "bob", clear: true });
    expect((await bob.call(TEAM_METHODS.accountProfileUpdate, { displayName: "Bobby" })).code).toBeUndefined();
    expect((await bob.call(TEAM_METHODS.accountTokensCreate, { name: "ci" })).code).toBeUndefined();
  });

  it("caps an API token's lifetime and its reach, and refuses a policy it cannot read", async () => {
    const { ada, bob } = await administered();
    await ada.value(TEAM_METHODS.adminUsersPolicySet, { usernames: ["bob"], policy: { apiTokens: "read", apiTokenMaxDays: 30 } });

    expect((await bob.call(TEAM_METHODS.accountTokensCreate, { name: "ci", write: true })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.accountTokensCreate, { name: "ci", expiresInDays: 60 })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.accountTokensCreate, { name: "ci", expiresInDays: 30 })).code).toBeUndefined();

    expect((await ada.call(TEAM_METHODS.adminUsersPolicySet, { username: "bob", policy: { apiTokens: "sometimes" } })).code).toBe("bad-params");
    expect((await ada.call(TEAM_METHODS.adminPoliciesSave, { name: "", policy: {} })).code).toBe("bad-params");
    await ada.value(TEAM_METHODS.adminPoliciesSave, { name: "same", policy: {} });
    expect((await ada.call(TEAM_METHODS.adminPoliciesSave, { name: "same", policy: {} })).code).toBe("bad-params");
  });
});

describe("a session opened with an API token that names its projects", () => {
  it("is its account in those projects and nobody in any other, however the other is reached", async () => {
    // The token's list was asked about once, on the way in, of the one
    // parameter called `project`. A thread, a comment or an attached record of
    // another project is reached by its own id, and a list across projects by
    // no parameter at all: each was answered by what the account may do.
    const team = await harness();
    const adaId = await account(team.database, "ada");
    const first = createProject(team.database, { id: newProjectId(), name: "lighthouse", description: "", createdBy: adaId });
    const second = createProject(team.database, { id: newProjectId(), name: "harbour", description: "", createdBy: adaId });
    const ada = await team.connect(team.tokenFor("ada"));
    const opened = await ada.value(TEAM_METHODS.threadsCreate, {
      project: second.id,
      anchor: { document: "story/act-one.json" },
      body: "said in harbour",
    });
    const thread = (opened["thread"] as { id: string }).id;
    const comment = (opened["comment"] as { id: string }).id;
    const attached = await ada.value(TEAM_METHODS.overlayPut, {
      project: second.id,
      anchor: { document: "story/act-one.json", revision: "rev-1" },
      kind: "review",
      body: "{}",
    });
    const record = (attached["record"] as { id: string }).id;

    const token = createApiToken(team.database, adaId, { name: "ci", projects: [first.id], write: true });
    const scoped = await team.connect(token.token);

    // A list across projects is the projects it names.
    const listed = (await scoped.value(TEAM_METHODS.projectsList))["projects"] as { id: string }[];
    expect(listed.map((project) => project.id)).toEqual([first.id]);

    // Something inside the other project, by its own id, is not there.
    expect((await scoped.call(TEAM_METHODS.threadsGet, { thread })).code).toBe("not-found");
    expect((await scoped.call(TEAM_METHODS.threadsReply, { thread, body: "from a token kept elsewhere" })).code).toBe("not-found");
    expect((await scoped.call(TEAM_METHODS.commentsEdit, { comment, body: "rewritten" })).code).toBe("not-found");
    expect((await scoped.call(TEAM_METHODS.overlayPut, { id: record, anchor: { revision: "rev-2" }, body: "{\"mine\":1}" })).code).toBe("not-found");
    expect(await scoped.value(TEAM_METHODS.overlayDrop, { id: record })).toEqual({});
    expect((await scoped.send("subscribe", { topic: `project:${second.id}/threads` })).code).toBeDefined();

    // Named by the parameter the gate reads, the account is told why - it is its own project.
    const named = await scoped.call(TEAM_METHODS.projectsGet, { project: second.id });
    expect(named.code).toBe("refused");
    expect(named.message).toContain("does not reach");

    // Nothing in harbour moved, and the project the token is for answers as it always did.
    const after = await ada.value(TEAM_METHODS.threadsGet, { thread });
    expect((after["comments"] as { body: string }[]).map((one) => one.body)).toEqual(["said in harbour"]);
    expect(((await ada.value(TEAM_METHODS.overlayList, { project: second.id }))["records"] as { body: string }[]).map((one) => one.body)).toEqual(["{}"]);
    expect(await scoped.value(TEAM_METHODS.threadsList, { project: first.id })).toHaveProperty("threads");
    expect((await scoped.value(TEAM_METHODS.projectsGet, { project: first.id }))["project"]).toMatchObject({ id: first.id });
  });
});

describe("presence and live rooms stay inside their project", () => {
  /** ada's project, bob in it as an editor, and nora with an account and no role in it. */
  async function withOutsider(): Promise<{ team: Harness; project: string; ada: Client; bob: Client; nora: Client }> {
    const { team, project, ada, bob } = await withTwo();
    const noraId = await account(team.database, "nora");
    removeProjectMember(team.database, project, noraId);
    return { team, project, ada, bob, nora: await team.connect(team.tokenFor("nora")) };
  }

  it("lists nobody on a project the caller cannot see, scoped or not", async () => {
    const { project, ada, nora } = await withOutsider();
    await ada.value(TEAM_METHODS.clientsAnnounce, { ...announcement("nomen", project), editing: "story-1" });
    await nora.value(TEAM_METHODS.clientsAnnounce, announcement("the-imac"));

    expect((await nora.value(TEAM_METHODS.clientsList, { project }))["clients"]).toEqual([]);
    // Unscoped, nora still sees who is connected without a project - herself -
    // and nothing of who has ada's project open or what they are editing.
    const everyone = (await nora.value(TEAM_METHODS.clientsList, {}))["clients"] as { id: string }[];
    expect(everyone.map((each) => each.id)).toEqual(["the-imac"]);
    expect(((await ada.value(TEAM_METHODS.clientsList, {}))["clients"] as unknown[]).length).toBe(2);
  });

  it("will not let somebody outside the project listen to a room in it", async () => {
    const { project, ada, nora } = await withOutsider();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1", rule: "code" });
    const session = (opened["session"] as { id: string }).id;

    // The four digits find the room for somebody in its project, and for
    // nobody else: to nora they are four digits no room is using.
    const found = await nora.call(TEAM_METHODS.liveByCode, { code: opened["code"] });
    expect(found.code).toBe("not-found");
    expect((await nora.send("subscribe", { topic: `live:${session}` })).code).toBe("not-found");
  });

  it("answers a room's code only to somebody who can see the room's project", async () => {
    // There are ten thousand codes. Answered to any signed-in account, working
    // through them listed every open room on the server: its project, the
    // document, its title, who is in it and what their machines are called.
    const { project, ada, bob, nora } = await withOutsider();
    await ada.value(TEAM_METHODS.clientsAnnounce, { ...announcement("nomen", project), label: "Ada's laptop" });
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1", title: "Chapter 3", rule: "code" });
    const session = (opened["session"] as { id: string }).id;
    const code = opened["code"] as string;
    const unused = code === "0000" ? "0001" : "0000";

    // The same answer, word for word, as a code nobody is using.
    const taken = await nora.call(TEAM_METHODS.liveByCode, { code });
    const free = await nora.call(TEAM_METHODS.liveByCode, { code: unused });
    expect(taken.code).toBe("not-found");
    expect(taken.message).toBe(free.message);
    // And joining by it is the same refusal, not one about announcing first.
    const joining = await nora.call(TEAM_METHODS.liveJoin, { code });
    expect(joining.code).toBe("not-found");
    expect(joining.message).toBe(taken.message);

    // Somebody in the project who was read the digits still finds the room.
    const found = await bob.value(TEAM_METHODS.liveByCode, { code });
    expect((found["session"] as { id: string }).id).toBe(session);
  });

  it("answers a room's id to somebody with no role in its project as it answers an id that names nothing", async () => {
    // Somebody taken out of the project still remembers the id. Each of these
    // used to say something other than "no such room" about a room that was
    // there, which is how to find out that it is.
    const { project, ada, nora } = await withOutsider();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const session = (opened["session"] as { id: string }).id;
    const nothing = randomUUID();

    for (const [method, params] of [
      [TEAM_METHODS.liveJoin, {}],
      [TEAM_METHODS.liveRequestJoin, {}],
      [TEAM_METHODS.liveSay, { payload: null }],
      [TEAM_METHODS.liveRule, { rule: "open" }],
      [TEAM_METHODS.liveAnswerJoin, { instance: "nomen", admit: true }],
      [TEAM_METHODS.liveClose, {}],
    ] as const) {
      const real = await nora.call(method, { session, ...params });
      const missing = await nora.call(method, { session: nothing, ...params });
      expect({ method, code: real.code, message: real.message }).toEqual({ method, code: "not-found", message: missing.message });
    }
  });

  it("takes a removed member out of the room's topic and out of the room", async () => {
    const { team, project, ada, bob } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("the-imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const session = (opened["session"] as { id: string }).id;
    await bob.value(TEAM_METHODS.liveJoin, { session });
    expect((await bob.send("subscribe", { topic: `live:${session}` })).code).toBeUndefined();

    await ada.value(TEAM_METHODS.projectsMembersRemove, { project, username: "bob" });
    await bob.until(() =>
      bob.events.some(
        (event) => (event.payload as { kind?: string; topic?: string }).kind === "subscription-withdrawn" &&
          (event.payload as { topic?: string }).topic === `live:${session}`,
      ),
    );
    const room = (await ada.value(TEAM_METHODS.liveList, { project }))["sessions"] as {
      members: { instance: string }[];
    }[];
    expect(room[0]?.members.map((member) => member.instance)).toEqual(["nomen"]);
    expect(((await ada.value(TEAM_METHODS.clientsList, { project }))["clients"] as unknown[]).length).toBe(1);
    void team;
  });
});

describe("a viewer watches a live room and does not take part in it", () => {
  /** ada's room on her project, open to walk in, with bob announced on it as a viewer. */
  async function withViewer(): Promise<{ team: Harness; project: string; session: string; ada: Client; bob: Client }> {
    const { team, project, ada, bob } = await withTwo();
    setProjectMember(team.database, { projectId: project, userId: requireUser(team.database, "bob").id, role: "viewer" });
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("the-imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    return { team, project, session: (opened["session"] as { id: string }).id, ada, bob };
  }

  it("refuses a viewer opening, joining, asking into or speaking in a room", async () => {
    const { project, session, bob } = await withViewer();
    expect((await bob.call(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.liveJoin, { session })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.liveRequestJoin, { session })).code).toBe("refused");
    expect((await bob.call(TEAM_METHODS.liveSay, { session, payload: { op: "set" } })).code).toBe("refused");
  });

  it("still lets a viewer see the room and listen to it", async () => {
    const { project, session, bob } = await withViewer();
    const listed = (await bob.value(TEAM_METHODS.liveList, { project }))["sessions"] as { id: string }[];
    expect(listed.map((one) => one.id)).toEqual([session]);
    expect((await bob.send("subscribe", { topic: `live:${session}` })).code).toBeUndefined();
  });

  it("takes a member made a viewer out of the room it is in", async () => {
    const { project, ada, bob } = await withTwo();
    await ada.value(TEAM_METHODS.clientsAnnounce, announcement("nomen", project));
    await bob.value(TEAM_METHODS.clientsAnnounce, announcement("the-imac", project));
    const opened = await ada.value(TEAM_METHODS.liveOpen, { project, revision: "rev-1", story: "story-1" });
    const session = (opened["session"] as { id: string }).id;
    await bob.value(TEAM_METHODS.liveJoin, { session });

    await ada.value(TEAM_METHODS.projectsMembersSet, { project, username: "bob", role: "viewer" });
    const members = async () =>
      (((await ada.value(TEAM_METHODS.liveList, { project }))["sessions"] as { members: { instance: string }[] }[])[0]?.members ?? [])
        .map((member) => member.instance);
    expect(await members()).toEqual(["nomen"]);
    expect((await bob.call(TEAM_METHODS.liveSay, { session, payload: null })).code).toBe("refused");
    // Still on the project, as a viewer is: the instance stays where the room went.
    expect(((await ada.value(TEAM_METHODS.clientsList, { project }))["clients"] as unknown[]).length).toBe(2);
  });
});

describe("an operator taking an account's access away ends what it has open", () => {
  it("says goodbye to a disabled account at once, not at its next call", async () => {
    const { ada, bob } = await administered();
    await ada.value(TEAM_METHODS.adminUsersDisable, { username: "bob" });
    await bob.until(() => bob.byes.length > 0);
    expect(bob.byes[0]?.code).toBe("unauthenticated");
  });

  it("says goodbye to an account whose tokens were revoked", async () => {
    const { ada, bob } = await administered();
    await ada.value(TEAM_METHODS.adminUsersRevokeTokens, { username: "bob" });
    await bob.until(() => bob.byes.length > 0);
    expect(bob.byes[0]?.code).toBe("unauthenticated");
  });

  it("takes the admin topics back from an operator who is one no longer", async () => {
    const team = await harness();
    await account(team.database, "ada", { groups: [ADMIN_ROLE] });
    await account(team.database, "cy", { groups: [ADMIN_ROLE] });
    const ada = await team.connect(team.tokenFor("ada"));
    const cy = await team.connect(team.tokenFor("cy"));
    expect((await cy.send("subscribe", { topic: "admin/users" })).code).toBeUndefined();

    await ada.value(TEAM_METHODS.adminUsersRevokeAdmin, { username: "cy" });
    await cy.until(() =>
      cy.events.some(
        (event) => (event.payload as { kind?: string; topic?: string }).kind === "subscription-withdrawn" &&
          (event.payload as { topic?: string }).topic === "admin/users",
      ),
    );
    expect(cy.byes).toEqual([]);
  });
});
