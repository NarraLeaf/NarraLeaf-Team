import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { GrpcCallError, unaryCall } from "../src/grpc/client.js";
import { METHOD_CREATE_RESOURCE, encodeCreateResourceRequest, type Repository } from "../src/grpc/messages.js";
import { GRPC_PERMISSION_DENIED } from "../src/grpc/status.js";
import { identityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { createUser, type UserRecord } from "../src/identity/users.js";
import { setProjectCreators, setProjectDeleters } from "../src/identity/settings.js";
import { createWebSession, WEB_SESSION_COOKIE } from "../src/identity/websessions.js";
import * as packages from "../src/projects/package.js";
import { mintToken } from "../src/identity/tokens.js";
import { deletionTarget } from "../src/projects/delete.js";
import { startAuthorizationService } from "../src/projects/service.js";
import { mayRemoveProject } from "../src/projects/answers.js";
import { createProject, findProjectById, listProjects, newProjectId, resourceIdOf } from "../src/projects/registry.js";
import * as repositories from "../src/projects/repository.js";
import { RepositoryNotEmptyError } from "../src/projects/workingCopy.js";
import { mintingConfig, type TeamService } from "../src/team/service.js";
import { serveUploads } from "../src/web/uploads.js";
import { encodeMsgpack } from "./msgpack-fixture.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-import-");
const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);

const closing: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closing.length > 0) await closing.pop()?.();
});

function record(id: string, name: string): Repository {
  return { id, name, description: "", defaultBranchId: newProjectId(), defaultBranchName: "main", creator: "ada", created: 1, metadata: "" };
}

const MAGIC = Buffer.from([0x4e, 0x4c, 0x53, 0x50, 0x4b, 0x47, 0x00, 2]);

/** A package in the current layout, from files and an index that may be told to lie. */
function pack(files: Array<[string, Buffer]>, index: Record<string, unknown> = {}): Buffer {
  const encoded = encodeMsgpack({
    format: "narraleaf-studio.project-package",
    version: 2,
    createdAt: "2026-11-25T00:00:00.000Z",
    projectName: "Demo",
    directories: [],
    files: files.map(([path, bytes]) => ({ path, size: bytes.length })),
    ...index,
  });
  const trailer = Buffer.alloc(4);
  trailer.writeUInt32LE(encoded.length, 0);
  return Buffer.concat([MAGIC, ...files.map(([, bytes]) => bytes), encoded, trailer]);
}

const valid = pack([["Demo.nlproj", Buffer.from("project-file")], ["story/main.json", Buffer.from("{}")]]);
const refused = () => new GrpcCallError(GRPC_PERMISSION_DENIED, "refused", "create");

async function setup() {
  const root = await temporaryRoot();
  const layout = identityLayout(root);
  const database: DatabaseSync = await openMigratedDatabase(layout.databasePath);
  closing.push(() => database.close());
  const keys = await KeyStore.open(layout.keysDir);
  const user: UserRecord = await createUser(database, hasher, { username: "ada", password: "a password nobody guesses" });
  setProjectCreators(database, "everyone");
  setProjectDeleters(database, "admins");
  const create = vi.spyOn(repositories, "repositoryCreate").mockImplementation(async ({ id, name }) => record(id, name));
  const seed = vi.fn(async (id: string, write: (place: (path: string) => string) => Promise<readonly string[]>) => ({
    changed: await write((path) => join(root, id, path)), revision: "initial",
  }));
  const service = { database, keys, root, config: identityConfig({ dataPort: 12345 }), dataPort: 12345, authorities: { seed } } as unknown as TeamService;
  const token = mintToken(user, keys.signingKey, mintingConfig(service)).token;
  const server = createServer((req, res) => {
    if (!serveUploads(service, undefined, req, res, req.url!)) res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  closing.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  const origin = `http://127.0.0.1:${address.port}`;
  const send = async (bytes = valid, name = "demo", existing?: string) => {
    const path = existing ? `${existing}/package` : "import";
    const response = await fetch(`${origin}/api/team/v1/projects/${path}`, {
      method: existing ? "PUT" : "POST", body: new Uint8Array(bytes),
      headers: { authorization: `Bearer ${token}`, "x-project-name": name, "x-project-description": encodeURIComponent("概要") },
    });
    return { status: response.status, ...await response.json() as { projectId?: string; cleanup?: string; heldRepositoryId?: string } };
  };
  return { root, database, user, create, seed, send, service, origin };
}

it("validates before allocating a row and enforces project creation policy", async () => {
  const { database, create, send } = await setup();
  database.exec("CREATE TRIGGER no_create BEFORE INSERT ON projects BEGIN SELECT RAISE(ABORT, 'unexpected create'); END");
  expect(await send(Buffer.from("damaged"))).toMatchObject({ status: 400, cleanup: "not-created" });
  expect(await send(pack([["story.json", Buffer.alloc(1)]]))).toMatchObject({ status: 400, cleanup: "not-created" });
  const collision = pack([["Demo.nlproj/a", Buffer.from("y")], ["Demo.nlproj", Buffer.from("x")]]);
  expect(await send(collision)).toMatchObject({ status: 400, cleanup: "not-created" });
  setProjectCreators(database, "admins");
  expect(await send()).toMatchObject({ status: 403, cleanup: "not-created" });
  expect(create).not.toHaveBeenCalled();
});

it("lets a member retry a refused import by name without granting deletion rights", async () => {
  const { root, database, user, service, create, send } = await setup();
  const other = createProject(database, { id: newProjectId(), name: "other", createdBy: user.id });
  expect(mayRemoveProject(service, user, "owner")).toBe(false);
  create.mockRejectedValueOnce(refused());
  expect(await send()).toMatchObject({ cleanup: "cleaned" });
  expect(listProjects(database)).toEqual([other]);
  const result = await send();
  expect(result).toMatchObject({ status: 200 });
  expect(findProjectById(database, result.projectId!)).toMatchObject({ description: "概要" });
  expect(await readFile(join(root, result.projectId!, "story/main.json"), "utf8")).toBe("{}");
  expect(await readdir(join(root, "imports"))).toEqual([]);
  expect(mayRemoveProject(service, user, "owner")).toBe(false);
  expect(findProjectById(database, other.id)).toEqual(other);
});

it("leaves a registered project alone on name conflict and legacy PUT refusal", async () => {
  const { database, user, create, seed, send } = await setup();
  const existing = createProject(database, { id: newProjectId(), name: "demo", createdBy: user.id });
  expect(await send()).toMatchObject({ status: 409, cleanup: "not-created" });
  expect(create).not.toHaveBeenCalled();
  seed.mockRejectedValueOnce(new RepositoryNotEmptyError());
  expect(await send(valid, "demo", existing.id)).toMatchObject({ status: 409 });
  expect(listProjects(database)).toEqual([existing]);
});

it.each(["snapshot", "changed ticket", "changed description", "membership", "related data"])("guards the rollback against a concurrent %s", async (change) => {
  const { database, create, send } = await setup();
  create.mockImplementationOnce(async ({ id }) => {
    expect(findProjectById(database, id)).toBeUndefined();
    if (change === "snapshot") database.prepare("INSERT INTO doc_snapshots(project_id,seq,at) VALUES (?,1,1)").run(id);
    else if (change === "changed ticket") database.prepare("UPDATE projects SET client_id=NULL WHERE id=?").run(id);
    else if (change === "membership") database.prepare("UPDATE project_members SET role='editor' WHERE project_id=?").run(id);
    else if (change === "related data") {
      database.exec("CREATE TABLE child (project_id TEXT REFERENCES projects(id) ON DELETE CASCADE)");
      database.prepare("INSERT INTO child VALUES (?)").run(id);
    }
    else database.prepare("UPDATE projects SET description='new' WHERE id=?").run(id);
    throw refused();
  });
  expect(await send()).toMatchObject({ cleanup: "retained" });
  expect(listProjects(database)).toHaveLength(1);
  if (change === "snapshot") expect(database.prepare("SELECT seq FROM doc_snapshots").get()?.seq).toBe(1);
});

it("keeps a concurrent first commit and excludes a competing import for the same name", async () => {
  const { database, create, seed, send } = await setup();
  create.mockImplementationOnce(async ({ id, name }) => {
    expect(await send()).toMatchObject({ status: 409, cleanup: "not-created" });
    return record(id, name);
  });
  seed.mockImplementationOnce(async (id) => {
    database.prepare("INSERT INTO doc_snapshots(project_id,seq,at) VALUES (?,1,1)").run(id);
    throw new RepositoryNotEmptyError();
  });
  expect(await send()).toMatchObject({ status: 409, cleanup: "retained" });
  expect(database.prepare("SELECT seq FROM doc_snapshots").get()?.seq).toBe(1);
  expect(listProjects(database)).toHaveLength(1);
  expect(create).toHaveBeenCalledTimes(1);
});

it.each(["create", "push"])("retains the project if the %s response was lost", async (step) => {
  const { database, create, seed, send } = await setup();
  (step === "create" ? create : seed).mockRejectedValueOnce(new Error("disconnected"));
  const result = await send();
  expect(result).toMatchObject({ status: 502, cleanup: "unknown" });
  expect(findProjectById(database, result.projectId!)).toMatchObject({ name: "demo" });
  expect(await send()).toMatchObject({ status: 409, cleanup: "not-created" });
});

it("disarms cleanup on the real authorization callback even if the create reply reports failure", async () => {
  const { service, create, send, database } = await setup();
  const server = await startAuthorizationService({
    port: 0, database, keys: service.keys, config: service.config, log: () => undefined,
  });
  closing.push(() => server.close());
  create.mockImplementationOnce(async ({ id, name, token }) => {
    expect(deletionTarget(database, { name, repositoryId: id })).toEqual({ kind: "not-found" });
    // As loreserver asks: with the authorization of whoever asked it, which is
    // the token the import minted for the account importing.
    await unaryCall({
      url: server.url, path: METHOD_CREATE_RESOURCE, timeoutMs: 2000, authorization: `Bearer ${token}`,
      message: encodeCreateResourceRequest({ resourceId: resourceIdOf(id), resourceName: name }),
    });
    expect(findProjectById(database, id)).toMatchObject({ name });
    throw refused();
  });
  expect(await send()).toMatchObject({ cleanup: "retained" });
  expect(listProjects(database)).toHaveLength(1);
});

it("releases a failed local extraction for the next attempt without contacting the repository", async () => {
  const { send, create, database } = await setup();
  vi.spyOn(packages, "copyPackageFiles").mockRejectedValueOnce(new Error("disk full"));
  expect(await send()).toMatchObject({ cleanup: "cleaned" });
  expect(listProjects(database)).toEqual([]);
  expect(create).not.toHaveBeenCalled();
  expect(await send()).toMatchObject({ status: 200 });
});

it("accepts the console's same-origin upload and rechecks permission after extraction", async () => {
  const { origin, user, database, create } = await setup();
  const cookie = `${WEB_SESSION_COOKIE}=${createWebSession(database, user).cookie}`;
  const upload = (originHeader: string) => fetch(`${origin}/api/team/v1/projects/import`, {
    method: "POST", headers: { cookie, origin: originHeader, "x-project-name": "demo" }, body: new Uint8Array(valid),
  });
  expect((await upload("https://elsewhere.invalid")).status).toBe(403);
  const copy = packages.copyPackageFiles;
  vi.spyOn(packages, "copyPackageFiles").mockImplementationOnce(async (...args) => {
    setProjectCreators(database, "admins");
    return copy(...args);
  });
  expect(await (await upload(origin)).json()).toMatchObject({ cleanup: "cleaned" });
  expect(create).not.toHaveBeenCalled();
  setProjectCreators(database, "everyone");
  expect((await upload(origin)).status).toBe(200);
});

it("keeps an ambiguous repository conflict and never targets the repository holding another name", async () => {
  const { create, database, send } = await setup();
  const other = newProjectId();
  create.mockImplementationOnce(async ({ id }) => {
    throw new GrpcCallError(6, `Repository demo already exist with id ${other} which does not match ${id}`, "create");
  });
  expect(await send()).toMatchObject({ status: 409, cleanup: "not-created", heldRepositoryId: other });
  expect(listProjects(database)).toEqual([]);
  create.mockRejectedValueOnce(new GrpcCallError(6, "ambiguous", "create"));
  expect(await send()).toMatchObject({ status: 409, cleanup: "unknown" });
  expect(listProjects(database)).toHaveLength(1);
});
