// Which bytes a saved version holds for a file that was given bytes more than once.
//
// These run the authorities over the working copy's own code - Lore's verbs are replaced below,
// as in workingCopy.test.ts - because what is written is decided in one file and done in another.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { authorityWorkingCopyPath } from "../src/projects/cache.js";
import { useTemporaryRoots } from "./temporary.js";

vi.mock("../src/lore/verbs.js", async (actual) => ({
  ...(await actual<typeof import("../src/lore/verbs.js")>()),
  cloneRepository: vi.fn(async () => undefined),
  commitStaged: vi.fn(async () => ({ revision: `r${(revisions += 1)}` })),
  flushRepository: vi.fn(async () => undefined),
  loginWithToken: vi.fn(async () => undefined),
  pushBranch: vi.fn(async () => undefined),
  releaseRepository: vi.fn(async () => undefined),
  revisionHistory: vi.fn(async () => []),
  stagePaths: vi.fn(async () => undefined),
  syncRevision: vi.fn(async () => undefined),
}));

let revisions = 0;

const { ProjectAuthorities } = await import("../src/authority/manager.js");
const { commitSnapshot } = await import("../src/projects/workingCopy.js");
type OwedBytesKeeper = import("../src/authority/manager.js").OwedBytesKeeper;

const temporaryRoot = useTemporaryRoots("nlteam-asset-replace-");

const PROJECT = "0123456789abcdef0123456789abcdef";
const IMAGE = "ab12cd34-0000-4000-8000-000000000001";
const CONTENT = "assets/content/ab/12/cd34000040008000000000000001";
const RECORDS = "assets/assets.metadata.image.json";
const DIGEST = "b".repeat(64);
// A zero byte in each, so that what is held is held as bytes and not read as text.
const OLD = Buffer.from([0, 1, 1, 1]);
const NEW = Buffer.from([0, 2, 2, 2, 2]);
const NEWER = Buffer.from([0, 3, 3, 3, 3, 3]);

const opened: DatabaseSync[] = [];
afterEach(() => {
  while (opened.length > 0) {
    opened.pop()?.close();
  }
});

interface Arranged {
  readonly db: DatabaseSync;
  readonly copy: string;
  /** What the blob store holds, by transfer. A transfer that has not arrived is not here. */
  readonly arrived: Map<string, Buffer>;
  readonly kept: Map<string, Buffer>;
  readonly clock: { now: number };
  /** The authorities over this project, as a server that has just started. */
  start(): InstanceType<typeof ProjectAuthorities>;
  /** One file of the working copy, which is what the last saved version holds. */
  saved(path: string): Promise<Buffer | undefined>;
}

/** A project whose last version holds the one image, as `OLD`. */
async function arrange(): Promise<Arranged> {
  const root = await temporaryRoot();
  const db = await openMigratedDatabase(identityLayout(root).databasePath);
  opened.push(db);
  db.prepare("INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES ('u1', 'ada', 'Ada', 'x', 1)").run();
  db.prepare("INSERT INTO projects (id, name, description, created_by, created_at) VALUES (?, 'harbour', '', 'u1', 1)").run(PROJECT);

  const copy = authorityWorkingCopyPath(root, PROJECT);
  await mkdir(join(copy, ".lore"), { recursive: true });
  await mkdir(join(copy, "assets/content/ab/12"), { recursive: true });
  await writeFile(join(copy, CONTENT), OLD);
  await writeFile(join(copy, RECORDS), JSON.stringify({ [IMAGE]: { id: IMAGE, type: "image", name: "classroom", hash: "old" } }));
  await writeFile(`${copy}.ready`, "whole\n");

  const options = { root, projectId: PROJECT, projectName: "harbour", remote: "lore://127.0.0.1:1" };
  const arrived = new Map<string, Buffer>();
  const kept = new Map<string, Buffer>();
  const keeper: OwedBytesKeeper = {
    save: async (_project, transferId, bytes) => void kept.set(transferId, bytes),
    load: async (_project, transferId) => kept.get(transferId),
    drop: async (_project, transferId) => void kept.delete(transferId),
  };
  const clock = { now: 0 };
  const documents = async () => ({
    revision: "r0",
    files: new Map<string, unknown>([[RECORDS, JSON.parse(await readFile(join(copy, RECORDS), "utf8")) as unknown]]),
    unreadable: [],
  });
  return {
    db,
    copy,
    arrived,
    kept,
    clock,
    start: () => new ProjectAuthorities({
      database: db,
      open: documents,
      openAt: documents,
      // As ../src/up.ts wires it.
      commit: (_project, files, message, blobs, keep) => commitSnapshot({ ...options, removeMissing: true }, files, message, blobs, keep),
      collectBytes: async (_project, transferId) => arrived.get(transferId),
      keepBytes: keeper,
      publish: () => undefined,
      clock: () => clock.now,
      idleSnapshotMs: 1000,
      retainMs: 10_000_000,
    }),
    saved: async (path) => readFile(join(copy, path)).catch(() => undefined),
  };
}

let sent = 0;

/** Somebody replaces the image online: the record changes, and the bytes come as a transfer. */
function replace(transferId: string, hash: string) {
  return {
    clientId: `replace-${(sent += 1)}`,
    accountId: "u1",
    by: "Ada",
    document: { doc: "assets", assetType: "image" },
    op: {
      op: "replace-asset-content",
      assetType: "image",
      assetId: IMAGE,
      record: { id: IMAGE, type: "image", name: "classroom", hash },
      bytes: { from: "transfer", parts: [{ path: null, transferId, size: 5, digest: DIGEST }] },
    },
  };
}

const blob = (transferId: string, bytes: Buffer) => ({ blob: { transferId, digest: DIGEST, size: bytes.length } });
const inline = (bytes: Buffer) => ({ encoding: "base64", data: bytes.toString("base64") });

describe("an asset's content, replaced where it is", () => {
  it("lets go of what it kept of a transfer nothing will be written from", async () => {
    const project = await arrange();
    const server = project.start();
    project.arrived.set("t1", NEW);
    project.arrived.set("t2", NEWER);
    await server.intent(PROJECT, replace("t1", "new"));
    await server.bytesArrived(PROJECT, "t1");
    expect([...project.kept.keys()]).toEqual(["t1"]);
    await server.intent(PROJECT, replace("t2", "newer"));
    await server.bytesArrived(PROJECT, "t2");
    await server.snapshot(PROJECT);
    project.clock.now = 120_000;
    await server.tick();
    expect([...project.kept.keys()]).toEqual([]);
  });
});

describe("a whole file sent twice before a version is saved", () => {
  const ICON = "icon.png";
  const file = (content: unknown) => ({
    clientId: `icon-${(sent += 1)}`,
    accountId: "u1",
    by: "Ada",
    document: { doc: "file", path: ICON },
    op: { op: "put-file", content },
  });

  it("is saved as it was sent last, when the first went as a transfer and the second inside its edit", async () => {
    const project = await arrange();
    const server = project.start();
    project.arrived.set("t1", NEW);
    await server.intent(PROJECT, file(blob("t1", NEW)));
    await server.bytesArrived(PROJECT, "t1");
    await server.intent(PROJECT, file(inline(NEWER)));
    await server.snapshot(PROJECT);
    expect(await project.saved(ICON)).toEqual(NEWER);
  });

  it("stays removed when it was removed after a transfer for it was named", async () => {
    const project = await arrange();
    const server = project.start();
    project.arrived.set("t1", NEW);
    await server.intent(PROJECT, file(blob("t1", NEW)));
    await server.bytesArrived(PROJECT, "t1");
    await server.intent(PROJECT, file(null));
    await server.snapshot(PROJECT);
    expect(await project.saved(ICON)).toBeUndefined();
  });
});
