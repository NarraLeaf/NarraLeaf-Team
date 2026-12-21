/**
 * The addresses a live session's bytes travel over.
 *
 * What is worth asserting here is the four things this replaced a message channel to get: that a
 * file larger than any message limit goes across whole and byte for byte, that an interrupted
 * transfer resumes from where it stopped rather than from nothing, that a reader held at the end of
 * a growing file is woken by the writer rather than by a poll, and that neither side has to hold
 * the file - which is asserted the only way it can be, by moving one that is far larger than the
 * old limit through a process nobody gave any more memory to.
 *
 * The door is asserted for the same reason tests/studio.test.ts asserts its own: the token and the
 * instance header are the whole of who may read these bytes, and a request this admitted wrongly
 * would be one machine reading another project's files.
 *
 * And who may write is asserted apart from who may read, because they stopped being one question
 * when this server began to keep what it carried. Having a project open admitted a viewer to every
 * verb here: to cancelling an editor's upload, to reserving the project's whole budget, and to
 * dropping a transfer an edit had already named and putting other bytes down under its name, which
 * the project authorities then filed in the project's next version.
 */
import { createServer, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { identityConfig, type IdentityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { mintToken } from "../src/identity/tokens.js";
import { setCollaboration } from "../src/identity/settings.js";
import { createUser, requireUser } from "../src/identity/users.js";
import { removeProjectMember, setProjectMember } from "../src/projects/members.js";
import { createProject, newProjectId } from "../src/projects/registry.js";
import { BLOB_PROJECT_BYTES, BLOB_PROJECT_TRANSFERS, TeamBlobStore, blobBytesOnDisk, type BlobLimits } from "../src/team/blobs.js";
import { TeamPresence } from "../src/team/presence.js";
import { type TeamService } from "../src/team/service.js";
import { serverCapabilities, methodTable } from "../src/team/methods.js";
import { teamMethods } from "../src/team/endpoint.js";
import { webHandler } from "../src/web/router.js";
import { DISCOVERY_PATH, type DiscoveryDocument } from "../src/identity/discovery.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-blobs-");

/** A port number nothing is listening on, borrowed and given straight back. */
async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}


const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);
const PASSWORD = "a password nobody guesses";

const DISCOVERY: DiscoveryDocument = {
  protocol: 1,
  name: "127.0.0.1",
  auth: { required: true, url: "https://127.0.0.1:54080" },
  data: { url: "lore://127.0.0.1:41337" },
  policy: { publishLineage: "merge" },
  capabilities: [],
  authority: { sha256: "" },
  version: "0.0.0-test",
};

const openServers: Server[] = [];
const openDatabases: DatabaseSync[] = [];
const openStores: TeamBlobStore[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (openStores.length > 0) {
    openStores.pop()?.close();
  }
  while (openDatabases.length > 0) {
    openDatabases.pop()?.close();
  }
});

interface Harness {
  readonly origin: string;
  readonly root: string;
  readonly project: string;
  readonly store: TeamBlobStore;
  readonly presence: TeamPresence;
  readonly database: DatabaseSync;
  readonly config: IdentityConfig;
  /** Ada's token and the instance she has this project open on. */
  readonly token: string;
  readonly instance: string;
  /** Somebody else, signed in, with nothing open. */
  readonly outsider: string;
  /**
   * The headers of somebody else with this project open on an installation of their own: `bob`,
   * who is an editor as every other account of a new project is, or `cy`, who is made a viewer.
   */
  readonly as: (username: "bob" | "cy", extra?: Record<string, string>) => Record<string, string>;
  /** Give an account a role in the project, or take it out with `none`. */
  readonly role: (username: string, role: "owner" | "editor" | "reviewer" | "viewer" | "none") => void;
}

async function harness(limits: Partial<BlobLimits> = {}): Promise<Harness> {
  const root = await temporaryRoot();
  const layout = identityLayout(root);
  const database = await openMigratedDatabase(layout.databasePath);
  openDatabases.push(database);
  const keys = await KeyStore.open(layout.keysDir);
  const config = identityConfig({});

  const ada = await createUser(database, hasher, { username: "ada", password: PASSWORD });
  await createUser(database, hasher, { username: "bob", password: PASSWORD });
  const cy = await createUser(database, hasher, { username: "cy", password: PASSWORD });
  const project = createProject(database, {
    id: newProjectId(),
    name: "lighthouse",
    createdBy: ada.id,
  });
  setProjectMember(database, { projectId: project.id, userId: cy.id, role: "viewer" });

  const store = await TeamBlobStore.open(root, limits);
  openStores.push(store);
  const presence = new TeamPresence(() => {});
  const instance = "nomen.7f3a";
  presence.announce("connection-1", "ada", {
    id: instance,
    label: "Nomen",
    agent: "NarraLeaf Studio 0.0.0-test",
    project: project.id,
  });

  const studio: TeamService = {
    database,
    keys,
    config,
    root,
    // Nothing here asks this server what it is, so this names a port borrowed
    // and given straight back rather than the one loreserver ordinarily
    // answers on: a number this machine said was free beats one this suite
    // hopes is.
    healthPort: await unusedPort(),
    dataPort: config.dataPort,
    blobs: true,
  };
  const server = createServer(
    webHandler(() => ({ ...DISCOVERY, capabilities: serverCapabilities(methodTable(teamMethods()), studio) }), {
      studio,
      blobs: { store, presence, service: studio },
    }),
  );
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  const tokenFor = (username: string): string =>
    mintToken(requireUser(database, username), keys.signingKey, config, { purpose: "sign-in" })
      .token;

  // Announced when first asked for, so that the cases above about who has nothing open stay true.
  const others = new Map<string, string>();
  const as = (username: "bob" | "cy", extra: Record<string, string> = {}): Record<string, string> => {
    let theirs = others.get(username);
    if (theirs === undefined) {
      theirs = `${username}.0001`;
      others.set(username, theirs);
      presence.announce(`connection-${username}`, username, {
        id: theirs,
        label: username,
        agent: "NarraLeaf Studio 0.0.0-test",
        project: project.id,
      });
    }
    return { authorization: `Bearer ${tokenFor(username)}`, "nl-instance": theirs, ...extra };
  };
  const role: Harness["role"] = (username, given) => {
    const userId = requireUser(database, username).id;
    if (given === "none") {
      removeProjectMember(database, project.id, userId);
    } else {
      setProjectMember(database, { projectId: project.id, userId, role: given });
    }
  };

  return {
    origin: `http://127.0.0.1:${port}`,
    root,
    project: project.id,
    store,
    presence,
    database,
    config,
    token: tokenFor("ada"),
    instance,
    outsider: tokenFor("bob"),
    as,
    role,
  };
}

function address(harness: Harness, transfer: string): string {
  return `${harness.origin}/api/team/v1/blobs/${harness.project}/${transfer}`;
}

function asAda(harness: Harness, extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${harness.token}`,
    "nl-instance": harness.instance,
    ...extra,
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Two digests for the reservations below that never send a byte. A reservation names a SHA-256,
 * so these are ones; what they are digests of does not matter to a file nobody finishes.
 */
const A_DIGEST = sha256(Buffer.from("a file"));
const ANOTHER_DIGEST = sha256(Buffer.from("another file"));

async function reserve(
  harness: Harness,
  transfer: string,
  length: number,
  digest: string,
): Promise<Response> {
  return fetch(`${address(harness, transfer)}?length=${length}&digest=${digest}`, {
    method: "POST",
    headers: asAda(harness),
  });
}

async function put(
  harness: Harness,
  transfer: string,
  offset: number,
  bytes: Uint8Array,
): Promise<Response> {
  return fetch(address(harness, transfer), {
    method: "PATCH",
    headers: asAda(harness, { "nl-blob-offset": String(offset) }),
    body: bytes,
  });
}

describe("carrying a file across", () => {
  it("takes a file far larger than any message this protocol has, and gives it back byte for byte", async () => {
    const held = await harness();
    // Well past the thirty-two megabytes the message channel this replaced could carry, and past
    // the sixteen kilobytes one message is: the point of the whole exercise is that neither figure
    // is a limit on a file any more.
    const bytes = randomBytes(48 * 1024 * 1024);
    const digest = sha256(bytes);

    expect((await reserve(held, "t-1", bytes.length, digest)).status).toBe(201);
    expect((await put(held, "t-1", 0, bytes)).status).toBe(200);

    const read = await fetch(address(held, "t-1"), { headers: asAda(held) });
    expect(read.status).toBe(200);
    const came = new Uint8Array(await read.arrayBuffer());
    expect(came.length).toBe(bytes.length);
    expect(sha256(came)).toBe(digest);
  });

  it("says how much of a file it holds, which is what a resumption asks first", async () => {
    const held = await harness();
    const bytes = randomBytes(4096);
    await reserve(held, "t-2", bytes.length, sha256(bytes));
    await put(held, "t-2", 0, bytes.subarray(0, 1000));

    const asked = await fetch(address(held, "t-2"), { method: "HEAD", headers: asAda(held) });
    expect(asked.status).toBe(200);
    expect(asked.headers.get("nl-blob-length")).toBe("4096");
    expect(asked.headers.get("nl-blob-received")).toBe("1000");
    expect(asked.headers.get("nl-blob-complete")).toBe("false");
    expect(asked.headers.get("nl-blob-digest")).toBe(sha256(bytes));
  });

  it("goes on from where a sender stopped rather than from nothing", async () => {
    const held = await harness();
    const bytes = randomBytes(30_000);
    const digest = sha256(bytes);
    await reserve(held, "t-3", bytes.length, digest);
    await put(held, "t-3", 0, bytes.subarray(0, 12_345));

    // Asking again with the same length and digest is the same reservation: a sender that lost its
    // connection between reserving and finishing must be able to say it again.
    expect((await reserve(held, "t-3", bytes.length, digest)).status).toBe(201);
    expect((await put(held, "t-3", 12_345, bytes.subarray(12_345))).status).toBe(200);

    const read = await fetch(address(held, "t-3"), { headers: asAda(held) });
    expect(sha256(new Uint8Array(await read.arrayBuffer()))).toBe(digest);
  });

  it("refuses an append that does not start where the file ends, and says where that is", async () => {
    const held = await harness();
    const bytes = randomBytes(2048);
    await reserve(held, "t-4", bytes.length, sha256(bytes));
    await put(held, "t-4", 0, bytes.subarray(0, 500));

    const wrong = await put(held, "t-4", 900, bytes.subarray(900));
    expect(wrong.status).toBe(409);
    expect(wrong.headers.get("nl-blob-received")).toBe("500");
  });

  it("refuses more bytes than were reserved, because that is a different file", async () => {
    const held = await harness();
    await reserve(held, "t-5", 100, sha256(randomBytes(100)));
    expect((await put(held, "t-5", 0, randomBytes(101))).status).toBe(400);
  });

  it("reads forward from where a receiver got to", async () => {
    const held = await harness();
    const bytes = randomBytes(9000);
    await reserve(held, "t-6", bytes.length, sha256(bytes));
    await put(held, "t-6", 0, bytes);

    const read = await fetch(address(held, "t-6"), {
      headers: asAda(held, { range: "bytes=4000-" }),
    });
    expect(read.status).toBe(206);
    const rest = new Uint8Array(await read.arrayBuffer());
    expect(rest.length).toBe(5000);
    expect(Buffer.from(rest).equals(bytes.subarray(4000))).toBe(true);
  });

  it("holds a reader at the end of a file that is still arriving, and wakes it when it grows", async () => {
    const held = await harness();
    const first = randomBytes(2000);
    const second = randomBytes(3000);
    const whole = Buffer.concat([first, second]);
    await reserve(held, "t-7", whole.length, sha256(whole));
    await put(held, "t-7", 0, first);

    // Started while the file is short. Nothing polls: this resolves because the append below wakes
    // it, which is what makes a file arrive on the far machine as it arrives here.
    const reading = fetch(address(held, "t-7"), { headers: asAda(held) }).then(async (response) =>
      new Uint8Array(await response.arrayBuffer()),
    );
    await new Promise<void>((settle) => setTimeout(settle, 50));
    await put(held, "t-7", 2000, second);

    expect(Buffer.from(await reading).equals(whole)).toBe(true);
  });
});

describe("what a project may have in flight", () => {
  it("refuses a reservation past the project's own budget, by name and before anything is sent", async () => {
    const held = await harness();
    const refused = await reserve(held, "t-8", BLOB_PROJECT_BYTES + 1, A_DIGEST);
    expect(refused.status).toBe(507);
    const body = (await refused.json()) as { limit: number };
    expect(body.limit).toBe(BLOB_PROJECT_BYTES);
    // Nothing was written, so nothing has to be swept: the refusal happens before the operation
    // naming the file is ever stated.
    expect(await blobBytesOnDisk(held.root, held.project, "t-8")).toBe(-1);
  });

  it("refuses a second reservation of the same name for a different file", async () => {
    const held = await harness();
    await reserve(held, "t-9", 10, A_DIGEST);
    expect((await reserve(held, "t-9", 20, ANOTHER_DIGEST)).status).toBe(409);
  });

  it("counts a file of no bytes against how many files a project may have here", async () => {
    // Bytes are what the budget above counts, and a file of none was free: a file in a directory
    // and an entry in a map, for a day, as many times as anybody cared to ask.
    const held = await harness({ transfers: 3 });
    const nothing = sha256(Buffer.alloc(0));
    for (const name of ["e-1", "e-2", "e-3"]) {
      expect((await reserve(held, name, 0, nothing)).status).toBe(201);
    }

    const refused = await reserve(held, "e-4", 0, nothing);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: string }).error).toContain("as many files in flight as it may (3)");
    expect(await blobBytesOnDisk(held.root, held.project, "e-4")).toBe(-1);

    // Room is made by one going, and the name that was refused was never used.
    await fetch(address(held, "e-1"), { method: "DELETE", headers: asAda(held) });
    expect((await reserve(held, "e-4", 0, nothing)).status).toBe(201);
  });

  it("gives a project room for a day of importing the smallest files it imports in bulk", () => {
    // The reasoning beside BLOB_PROJECT_TRANSFERS, put somewhere it can fail: the byte budget, in
    // files of 64 KiB.
    expect(BLOB_PROJECT_TRANSFERS).toBe(BLOB_PROJECT_BYTES / (64 * 1024));
  });

  it("counts what is reserved rather than what has arrived", async () => {
    const held = await harness();
    await reserve(held, "t-10", 5_000_000, A_DIGEST);
    expect(held.store.reservedFor(held.project)).toBe(5_000_000);
    expect(held.store.reservedFor("some other project")).toBe(0);
  });
});

describe("dropping", () => {
  it("deletes the bytes a cancelled transfer had already put down", async () => {
    const held = await harness();
    const bytes = randomBytes(4000);
    await reserve(held, "t-11", bytes.length, sha256(bytes));
    await put(held, "t-11", 0, bytes);
    expect(await blobBytesOnDisk(held.root, held.project, "t-11")).toBe(4000);

    const dropped = await fetch(address(held, "t-11"), { method: "DELETE", headers: asAda(held) });
    expect(dropped.status).toBe(204);
    expect(await blobBytesOnDisk(held.root, held.project, "t-11")).toBe(-1);
    expect(held.store.reservedFor(held.project)).toBe(0);
  });

  it("answers a second cancel the same way, because every machine in a room sends one", async () => {
    const held = await harness();
    await reserve(held, "t-12", 10, A_DIGEST);
    expect((await fetch(address(held, "t-12"), { method: "DELETE", headers: asAda(held) })).status)
      .toBe(204);
    expect((await fetch(address(held, "t-12"), { method: "DELETE", headers: asAda(held) })).status)
      .toBe(204);
  });

  it("takes what nobody has touched for a day, which is the backstop for a machine that never said", async () => {
    const held = await harness();
    await reserve(held, "t-13", 10, A_DIGEST);
    expect(held.store.count).toBe(1);

    expect(await held.store.sweep(Date.now())).toBe(0);
    expect(await held.store.sweep(Date.now() + 25 * 60 * 60 * 1000)).toBe(1);
    expect(held.store.count).toBe(0);
    expect(await blobBytesOnDisk(held.root, held.project, "t-13")).toBe(-1);
  });

  it("says when a file becomes whole, once, so the project authorities can keep what an edit named", async () => {
    const held = await harness();
    const whole: string[] = [];
    held.store.onComplete((project, transfer) => whole.push(`${project}/${transfer}`));
    const bytes = randomBytes(3000);
    await reserve(held, "t-15", bytes.length, sha256(bytes));
    await put(held, "t-15", 0, bytes.subarray(0, 1000));
    expect(whole).toEqual([]);
    await put(held, "t-15", 1000, bytes.subarray(1000));
    expect(whole).toEqual([`${held.project}/t-15`]);
  });

  it("empties the directory when it is opened, because every room it held has ended", async () => {
    const held = await harness();
    const bytes = randomBytes(1000);
    await reserve(held, "t-14", bytes.length, sha256(bytes));
    await put(held, "t-14", 0, bytes);
    expect(await blobBytesOnDisk(held.root, held.project, "t-14")).toBe(1000);

    const second = await TeamBlobStore.open(held.root);
    openStores.push(second);
    expect(second.count).toBe(0);
    expect(await blobBytesOnDisk(held.root, held.project, "t-14")).toBe(-1);
  });
});

describe("who may", () => {
  it("refuses a request with no token", async () => {
    const held = await harness();
    const refused = await fetch(address(held, "t-15"), {
      method: "HEAD",
      headers: { "nl-instance": held.instance },
    });
    expect(refused.status).toBe(401);
  });

  it("refuses a signed-in account whose installation does not have this project open", async () => {
    const held = await harness();
    const refused = await fetch(address(held, "t-15"), {
      method: "HEAD",
      headers: { authorization: `Bearer ${held.outsider}`, "nl-instance": held.instance },
    });
    // The instance named is real, and it is not this account's.
    expect(refused.status).toBe(403);
  });

  it("refuses a request that names no installation", async () => {
    const held = await harness();
    const refused = await fetch(address(held, "t-15"), {
      method: "HEAD",
      headers: { authorization: `Bearer ${held.token}` },
    });
    expect(refused.status).toBe(403);
  });

  it("refuses once the installation has gone, which is what closing a window is", async () => {
    const held = await harness();
    held.presence.dropConnection("connection-1");
    const refused = await fetch(address(held, "t-15"), { method: "HEAD", headers: asAda(held) });
    expect(refused.status).toBe(403);
  });

  it("refuses a project this server does not have", async () => {
    const held = await harness();
    const refused = await fetch(`${held.origin}/api/team/v1/blobs/nosuchproject/t-15`, {
      method: "HEAD",
      headers: asAda(held),
    });
    expect(refused.status).toBe(404);
  });

  it("refuses a name that could be a path rather than a name", async () => {
    const held = await harness();
    const refused = await fetch(
      `${held.origin}/api/team/v1/blobs/${held.project}/${encodeURIComponent("../../secrets")}`,
      { method: "HEAD", headers: asAda(held) },
    );
    expect(refused.status).toBe(404);
  });
});

describe("who may write", () => {
  it("lets a viewer read a file, and neither put one down nor take one away", async () => {
    const held = await harness();
    const bytes = randomBytes(4000);
    await reserve(held, "t-20", bytes.length, sha256(bytes));
    await put(held, "t-20", 0, bytes.subarray(0, 1000));

    // Having the project open is what reading asks, and a viewer has it open.
    const asked = await fetch(address(held, "t-20"), { method: "HEAD", headers: held.as("cy") });
    expect(asked.status).toBe(200);
    expect(asked.headers.get("nl-blob-received")).toBe("1000");

    const cancelled = await fetch(address(held, "t-20"), { method: "DELETE", headers: held.as("cy") });
    expect(cancelled.status).toBe(403);
    const reserved = await fetch(`${address(held, "t-21")}?length=${BLOB_PROJECT_BYTES}&digest=${A_DIGEST}`, {
      method: "POST",
      headers: held.as("cy"),
    });
    expect(reserved.status).toBe(403);
    const appended = await fetch(address(held, "t-20"), {
      method: "PATCH",
      headers: held.as("cy", { "nl-blob-offset": "1000" }),
      body: randomBytes(3000),
    });
    expect(appended.status).toBe(403);

    // The editor's upload is where it was, the project's budget is untouched, and it finishes.
    expect(held.store.reservedFor(held.project)).toBe(4000);
    expect((await put(held, "t-20", 1000, bytes.subarray(1000))).status).toBe(200);
    const read = await fetch(address(held, "t-20"), { headers: held.as("cy") });
    expect(sha256(new Uint8Array(await read.arrayBuffer()))).toBe(sha256(bytes));
  });

  it("is the same for a reviewer, who reads a project and does not write it", async () => {
    const held = await harness();
    held.role("cy", "reviewer");
    await reserve(held, "t-22", 10, A_DIGEST);

    expect((await fetch(address(held, "t-22"), { method: "HEAD", headers: held.as("cy") })).status).toBe(200);
    expect((await fetch(address(held, "t-22"), { method: "DELETE", headers: held.as("cy") })).status).toBe(403);
    expect(held.store.count).toBe(1);
  });

  it("lets only the installation that reserved a file append to it or take it away", async () => {
    // Bob is an editor, so this is not about his role. It is about whose file it is: the edit that
    // names this transfer is Ada's, and the bytes under its name have to be the ones she offered.
    const held = await harness();
    const bytes = randomBytes(4000);
    await reserve(held, "t-23", bytes.length, sha256(bytes));
    await put(held, "t-23", 0, bytes.subarray(0, 1000));

    const appended = await fetch(address(held, "t-23"), {
      method: "PATCH",
      headers: held.as("bob", { "nl-blob-offset": "1000" }),
      body: randomBytes(3000),
    });
    expect(appended.status).toBe(403);
    expect((await fetch(address(held, "t-23"), { method: "DELETE", headers: held.as("bob") })).status).toBe(403);
    // Saying the same words as the reservation does not make it his either.
    const again = await fetch(`${address(held, "t-23")}?length=${bytes.length}&digest=${sha256(bytes)}`, {
      method: "POST",
      headers: held.as("bob"),
    });
    expect(again.status).toBe(409);

    expect(await blobBytesOnDisk(held.root, held.project, "t-23")).toBe(1000);
    expect((await put(held, "t-23", 1000, bytes.subarray(1000))).status).toBe(200);
    expect((await fetch(address(held, "t-23"), { method: "DELETE", headers: asAda(held) })).status).toBe(204);
    expect(held.store.count).toBe(0);
  });

  it("still answers a cancel for a file that has already gone, whoever sends it", async () => {
    // Every machine in a room sends one. The machine that offered the file gets there, the object
    // goes, and the others are asking about nothing: that is not a refusal.
    const held = await harness();
    await reserve(held, "t-24", 10, A_DIGEST);
    expect((await fetch(address(held, "t-24"), { method: "DELETE", headers: asAda(held) })).status).toBe(204);
    expect((await fetch(address(held, "t-24"), { method: "DELETE", headers: held.as("bob") })).status).toBe(204);
  });

  it("lets an owner take away a file somebody else reserved", async () => {
    const held = await harness();
    const theirs = await fetch(`${address(held, "t-25")}?length=10&digest=${A_DIGEST}`, {
      method: "POST",
      headers: held.as("bob"),
    });
    expect(theirs.status).toBe(201);

    // Ada made the project, so she owns it.
    expect((await fetch(address(held, "t-25"), { method: "DELETE", headers: asAda(held) })).status).toBe(204);
    expect(held.store.count).toBe(0);
  });

  it("answers somebody with no role as if there were no project, whatever they still have announced", async () => {
    // An announcement lasts as long as its socket. The role is read from the table on every
    // request, so being taken out of a project is felt on the next one.
    const held = await harness();
    await reserve(held, "t-26", 10, A_DIGEST);
    const headers = held.as("bob");
    expect((await fetch(address(held, "t-26"), { method: "HEAD", headers })).status).toBe(200);

    held.role("bob", "none");

    for (const method of ["HEAD", "GET", "POST", "PATCH", "DELETE"]) {
      expect((await fetch(address(held, "t-26"), { method, headers })).status, method).toBe(404);
    }
    expect(held.store.count).toBe(1);
  });
});

describe("a name, once used", () => {
  it("is not reserved again after its file has gone, by anybody", async () => {
    // What this closes: an edit names a transfer, the transfer is dropped before it is whole, and
    // the same name is reserved for other bytes, which then arrive as the file the edit meant.
    const held = await harness();
    const bytes = randomBytes(2000);
    await reserve(held, "t-30", bytes.length, sha256(bytes));
    await put(held, "t-30", 0, bytes.subarray(0, 500));
    expect((await fetch(address(held, "t-30"), { method: "DELETE", headers: asAda(held) })).status).toBe(204);

    const other = randomBytes(2000);
    const theirs = await fetch(`${address(held, "t-30")}?length=${other.length}&digest=${sha256(other)}`, {
      method: "POST",
      headers: held.as("bob"),
    });
    expect(theirs.status).toBe(409);
    // Not even as the same file from the same machine: a name that has gone has gone.
    expect((await reserve(held, "t-30", bytes.length, sha256(bytes))).status).toBe(409);
    expect(await blobBytesOnDisk(held.root, held.project, "t-30")).toBe(-1);
  });

  it("is one name however it is cased, so reserving one cannot empty another's file", async () => {
    // On a host whose file system folds case these two are one file, and a reservation opens its
    // file for writing, which empties it. Held on every host, so a name means one thing anywhere.
    const held = await harness();
    const bytes = randomBytes(3000);
    await reserve(held, "blob-abc", bytes.length, sha256(bytes));
    await put(held, "blob-abc", 0, bytes);

    const other = randomBytes(100);
    const second = await fetch(`${address(held, "BLOB-ABC")}?length=${other.length}&digest=${sha256(other)}`, {
      method: "POST",
      headers: held.as("bob"),
    });
    expect(second.status).toBe(409);

    expect(await blobBytesOnDisk(held.root, held.project, "blob-abc")).toBe(3000);
    const read = await fetch(address(held, "blob-abc"), { headers: asAda(held) });
    expect(sha256(new Uint8Array(await read.arrayBuffer()))).toBe(sha256(bytes));
    // And it is found under either spelling, as the one object it is.
    const asked = await fetch(address(held, "Blob-ABC"), { method: "HEAD", headers: asAda(held) });
    expect(asked.headers.get("nl-blob-received")).toBe("3000");
    expect(held.store.count).toBe(1);
  });

  it("remembers only so many, oldest first, so that the memory of them is bounded", async () => {
    const held = await harness({ remembered: 2 });
    const by = { account: "u-ada", instance: "nomen.7f3a" };
    for (const name of ["old", "newer", "newest"]) {
      expect((await held.store.reserve({ project: held.project, transfer: name, length: 0, digest: sha256(Buffer.alloc(0)), by })).ok).toBe(true);
      await held.store.drop(held.project, name);
    }

    const refusalOf = async (name: string) => {
      const made = await held.store.reserve({ project: held.project, transfer: name, length: 0, digest: sha256(Buffer.alloc(0)), by });
      return made.ok ? "reserved" : made.refusal.kind;
    };
    expect(await refusalOf("newest")).toBe("used");
    expect(await refusalOf("newer")).toBe("used");
    // Three names went by and two are remembered: the oldest is the one that was let go.
    expect(await refusalOf("old")).toBe("reserved");
  });
});

describe("what arrives is what was reserved", () => {
  it("takes a reservation only with a digest it can hold the file to", async () => {
    const held = await harness();
    for (const digest of ["abc", "", "z".repeat(64), "a".repeat(63), "a".repeat(65), `${"a".repeat(64)}%0A`]) {
      const refused = await fetch(`${address(held, "t-40")}?length=10&digest=${digest}`, { method: "POST", headers: asAda(held) });
      expect(refused.status, JSON.stringify(digest)).toBe(400);
    }
    expect(held.store.count).toBe(0);
    // In either case, since a digest is a number and its letters are digits.
    expect((await reserve(held, "t-40", 10, A_DIGEST.toUpperCase())).status).toBe(201);
  });

  it("drops a file that does not hash to what was reserved, and never calls it whole", async () => {
    // The receivers check what they collect, and always did. This server did not, and it is a
    // receiver too: the project authorities copy a whole object into the project's next version.
    const held = await harness();
    const whole: string[] = [];
    held.store.onComplete((project, transfer) => whole.push(`${project}/${transfer}`));
    const promised = randomBytes(5000);
    const sent = randomBytes(5000);
    await reserve(held, "t-41", promised.length, sha256(promised));

    expect((await put(held, "t-41", 0, sent.subarray(0, 2000))).status).toBe(200);
    const last = await put(held, "t-41", 2000, sent.subarray(2000));

    expect(last.status).toBe(400);
    expect(((await last.json()) as { error: string }).error).toContain("does not hash to what was reserved");
    expect(whole).toEqual([]);
    expect(held.store.describe(held.project, "t-41")).toBeUndefined();
    expect(await blobBytesOnDisk(held.root, held.project, "t-41")).toBe(-1);
    // Which is what a sender asks next, and what stops it.
    expect((await fetch(address(held, "t-41"), { method: "HEAD", headers: asAda(held) })).status).toBe(404);
  });

  it("holds a file to its digest across a transfer that stopped and went on", async () => {
    const held = await harness();
    const bytes = randomBytes(300_000);
    await reserve(held, "t-42", bytes.length, sha256(bytes));
    for (let at = 0; at < bytes.length; at += 70_000) {
      expect((await put(held, "t-42", at, bytes.subarray(at, at + 70_000))).status).toBe(200);
    }

    expect(held.store.describe(held.project, "t-42")?.complete).toBe(true);
  });

  it("does not call a file whole until it has every byte", async () => {
    const held = await harness();
    const bytes = randomBytes(1000);
    await reserve(held, "t-43", bytes.length, sha256(bytes));
    await put(held, "t-43", 0, bytes.subarray(0, 999));

    expect(held.store.describe(held.project, "t-43")?.complete).toBe(false);
  });

  it("takes a file of no bytes only as what nothing hashes to", async () => {
    const held = await harness();
    expect((await reserve(held, "t-44", 0, A_DIGEST)).status).toBe(400);
    expect((await reserve(held, "t-45", 0, sha256(Buffer.alloc(0)))).status).toBe(201);
    expect(held.store.describe(held.project, "t-45")?.complete).toBe(true);

    // And a sender that appends nothing to it is told it landed, and so is whoever is waiting for
    // it, as before any of this was checked.
    const whole: string[] = [];
    held.store.onComplete((project, transfer) => whole.push(`${project}/${transfer}`));
    expect((await put(held, "t-45", 0, Buffer.alloc(0))).status).toBe(200);
    expect(whole).toEqual([`${held.project}/t-45`]);
  });
});

describe("what the server says it can do", () => {
  it("announces the capability only where there is somewhere to put a file", async () => {
    const held = await harness();
    const document = (await (await fetch(`${held.origin}${DISCOVERY_PATH}`)).json()) as {
      capabilities: string[];
    };
    expect(document.capabilities).toContain("blobs");
  });

  it("stops announcing it on a deployment closed to collaboration", async () => {
    const held = await harness();
    setCollaboration(held.database, "closed");

    const document = (await (await fetch(`${held.origin}${DISCOVERY_PATH}`)).json()) as {
      capabilities: string[];
    };

    // Nothing was restarted. The document is composed from the setting as it
    // stands, which is the whole reason the capability list is a function.
    expect(document.capabilities).not.toContain("blobs");
  });
});

describe("a deployment closed to collaboration", () => {
  it("carries no file for a live session, however far the transfer had got", async () => {
    // ⚠ The case the route's own check exists for. The announcement that admits
    // this request was made while the deployment was still open and lives until
    // the socket closes, and the transfer was agreed then too - so neither the
    // capability going quiet nor `live.*` refusing would have stopped this
    // request. The route reads the setting itself.
    const held = await harness();
    const bytes = randomBytes(2048);
    expect((await reserve(held, "t-closed", bytes.length, sha256(bytes))).status).toBe(201);
    expect((await put(held, "t-closed", 0, bytes.subarray(0, 1024))).status).toBe(200);

    setCollaboration(held.database, "closed");

    for (const method of ["HEAD", "GET", "PATCH", "POST", "DELETE"]) {
      const refused = await fetch(address(held, "t-closed"), { method, headers: asAda(held) });
      expect(refused.status).toBe(403);
    }
  });

  it("serves them again the moment it is opened, with nothing restarted", async () => {
    const held = await harness();
    const bytes = randomBytes(1024);
    await reserve(held, "t-reopened", bytes.length, sha256(bytes));
    setCollaboration(held.database, "closed");
    expect(
      (await fetch(address(held, "t-reopened"), { method: "HEAD", headers: asAda(held) })).status,
    ).toBe(403);

    setCollaboration(held.database, "open");

    expect(
      (await fetch(address(held, "t-reopened"), { method: "HEAD", headers: asAda(held) })).status,
    ).toBe(200);
  });
});
