// An asset's content replaced where it is, as a saved version holds it afterwards.
//
// An asset's file is named by the asset's id (`assets/content/<2>/<2>/<rest>`), so replacing an
// image writes new bytes at the same path. These run the authorities over the working copy's own
// code - Lore's verbs are replaced below, as in workingCopy.test.ts - because the two halves of
// the fault were in different files: one decided a file already at the path was the same file,
// the other told it to.
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { authorityWorkingCopyPath } from "../src/projects/cache.js";
import { useTemporaryRoots } from "./temporary.js";

vi.mock("../src/lore/verbs.js", async (actual) => ({
  ...(await actual<typeof import("../src/lore/verbs.js")>()),
  cloneRepository: vi.fn(async (globals: { repositoryPath: string }) => {
    repository.staged = [];
    if (repository.at !== undefined) {
      await cp(repository.at, globals.repositoryPath, { recursive: true });
    }
  }),
  commitStaged: vi.fn(async () => ({ revision: `r${(revisions += 1)}` })),
  flushRepository: vi.fn(async () => undefined),
  loginWithToken: vi.fn(async () => undefined),
  pushBranch: vi.fn(async (globals: { repositoryPath: string }) => {
    const staged = repository.staged;
    repository.staged = [];
    if (repository.refusals > 0) {
      repository.refusals -= 1;
      throw new Error("the push did not get there");
    }
    const at = repository.at;
    if (at === undefined) {
      return;
    }
    // Only what was staged is in the commit, so only that reaches the repository.
    for (const path of staged) {
      const there = join(at, relative(globals.repositoryPath, path));
      const bytes = await readFile(path).catch(() => undefined);
      if (bytes === undefined) {
        await rm(there, { force: true });
      } else {
        await mkdir(join(there, ".."), { recursive: true });
        await writeFile(there, bytes);
      }
    }
  }),
  releaseRepository: vi.fn(async () => undefined),
  revisionHistory: vi.fn(async () => []),
  stagePaths: vi.fn(async (_globals: unknown, paths: readonly string[]) => {
    repository.staged.push(...paths);
  }),
  syncRevision: vi.fn(async () => undefined),
}));

let revisions = 0;

/**
 * The repository, in the tests that give it somewhere to be ({@link withRepository}): a clone
 * copies it into the working copy, and a push writes what was staged over it. So a save that did
 * not get as far as its push is not in it, and a file that was written but never staged is not
 * either - which is how a working copy that was trusted when it should not have been shows.
 */
const repository: { at: string | undefined; staged: string[]; refusals: number } = { at: undefined, staged: [], refusals: 0 };

const { ProjectAuthorities } = await import("../src/authority/manager.js");
const { commitSnapshot } = await import("../src/projects/workingCopy.js");
const { openProjectFiles } = await import("../src/authority/project.js");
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
  repository.at = undefined;
  repository.staged = [];
  repository.refusals = 0;
});

interface Arranged {
  readonly db: DatabaseSync;
  readonly copy: string;
  /** What the blob store holds, by transfer. A transfer that has not arrived is not here. */
  readonly arrived: Map<string, Buffer>;
  readonly kept: Map<string, Buffer>;
  readonly clock: { now: number };
  /** How many saves are still to end where a transfer's bytes are read: after the documents are written. */
  readonly faults: { bytes: number };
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
  const faults = { bytes: 0 };
  const documents = async () => {
    if (repository.at !== undefined) {
      // As ../src/up.ts opens a project: through its working copy, which is made again from the
      // repository when it is not whole.
      const { history: _history, ...loaded } = await openProjectFiles(options);
      return { ...loaded, revision: "r0" };
    }
    return {
      revision: "r0",
      files: new Map<string, unknown>([[RECORDS, JSON.parse(await readFile(join(copy, RECORDS), "utf8")) as unknown]]),
      unreadable: [],
    };
  };
  return {
    db,
    copy,
    arrived,
    kept,
    clock,
    faults,
    start: () => new ProjectAuthorities({
      database: db,
      open: documents,
      openAt: documents,
      // As ../src/up.ts wires it.
      commit: (_project, files, message, blobs, keep) => commitSnapshot(
        { ...options, removeMissing: true },
        files,
        message,
        faults.bytes > 0
          ? blobs.map((blob) => ({
            path: blob.path,
            get bytes(): Buffer {
              faults.bytes -= 1;
              throw new Error("the disk gave out");
            },
          }))
          : blobs,
        keep,
      ),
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

/**
 * Give a project a repository, holding what its working copy holds now. The answer reads one file
 * of it: what somebody who cloned the project would get.
 */
async function withRepository(project: Arranged): Promise<(path: string) => Promise<Buffer | undefined>> {
  const at = `${project.copy}-repository`;
  await cp(project.copy, at, { recursive: true });
  repository.at = at;
  return async (path) => readFile(join(at, path)).catch(() => undefined);
}

const record = (hash: string) => ({ [IMAGE]: { id: IMAGE, type: "image", name: "classroom", hash } });
const records = (bytes: Buffer | undefined): unknown => JSON.parse(bytes?.toString("utf8") ?? "null");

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

/** Somebody sends the image's file whole, as a Studio back from offline does. */
function put(content: unknown) {
  return {
    clientId: `put-${(sent += 1)}`,
    accountId: "u1",
    by: "Ada",
    document: { doc: "file", path: CONTENT },
    op: { op: "put-file", content },
  };
}

const blob = (transferId: string, bytes: Buffer) => ({ blob: { transferId, digest: DIGEST, size: bytes.length } });
const inline = (bytes: Buffer) => ({ encoding: "base64", data: bytes.toString("base64") });

describe("an asset's content, replaced where it is", () => {
  it("is in the next saved version when it was replaced online", async () => {
    // The edit that replaces an image changes its record and names a transfer for its bytes. The
    // version saved after it held the new record over the old bytes: the file was already there.
    const project = await arrange();
    const server = project.start();
    project.arrived.set("t1", NEW);
    expect(await server.intent(PROJECT, replace("t1", "new"))).toMatchObject({ kind: "effect" });
    await server.bytesArrived(PROJECT, "t1");
    await server.snapshot(PROJECT);

    expect(await project.saved(CONTENT)).toEqual(NEW);
    expect(JSON.parse((await project.saved(RECORDS))!.toString("utf8"))).toMatchObject({ [IMAGE]: { hash: "new" } });
  });

  it("is in the next saved version when a Studio back from offline sent it as a transfer", async () => {
    const project = await arrange();
    const server = project.start();
    project.arrived.set("t1", NEW);
    expect(await server.intent(PROJECT, put(blob("t1", NEW)))).toMatchObject({ kind: "effect" });
    await server.bytesArrived(PROJECT, "t1");
    await server.snapshot(PROJECT);

    expect(await project.saved(CONTENT)).toEqual(NEW);
    // And held as what the version has, which is now true of it.
    expect((await server.base(PROJECT))?.files.get(CONTENT)).toEqual(NEW);
  });

  it("makes no new version when the same transfer comes round again", async () => {
    // A restart before the version reaches the disk has the edit applied again and its bytes owed
    // again. They are the bytes the file already holds: nothing is written, and no version is made.
    const project = await arrange();
    const first = project.start();
    project.arrived.set("t1", NEW);
    await first.intent(PROJECT, replace("t1", "new"));
    await first.bytesArrived(PROJECT, "t1");
    const saved = await first.snapshot(PROJECT);
    expect(saved.revision).toBeDefined();

    // The mark is put back to before the edit, as it is for a version the repository lost.
    project.db.prepare("UPDATE doc_snapshots SET seq = 0 WHERE project_id = ?").run(PROJECT);
    const second = project.start();
    expect((await second.snapshot(PROJECT)).revision).toBeUndefined();
    expect(await project.saved(CONTENT)).toEqual(NEW);
  });

  it("is the later of two replacements, whichever transfer arrives first", async () => {
    const project = await arrange();
    const server = project.start();
    await server.intent(PROJECT, replace("t1", "new"));
    await server.intent(PROJECT, replace("t2", "newer"));
    // The second one's bytes are here; the first one's are still on their way.
    project.arrived.set("t2", NEWER);
    await server.bytesArrived(PROJECT, "t2");
    await server.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEWER);

    // And now the first arrives. It is nobody's content any more.
    project.arrived.set("t1", NEW);
    await server.bytesArrived(PROJECT, "t1");
    project.clock.now = 5000;
    await server.tick();
    await server.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEWER);
  });

  it("is the later of two replacements when both transfers are here", async () => {
    const project = await arrange();
    const server = project.start();
    project.arrived.set("t1", NEW);
    project.arrived.set("t2", NEWER);
    await server.intent(PROJECT, replace("t1", "new"));
    await server.intent(PROJECT, replace("t2", "newer"));
    await server.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEWER);
  });

  it("is the later of two replacements after a restart between them and the version", async () => {
    const project = await arrange();
    const first = project.start();
    project.arrived.set("t1", NEW);
    project.arrived.set("t2", NEWER);
    await first.intent(PROJECT, replace("t1", "new"));
    await first.intent(PROJECT, replace("t2", "newer"));
    await first.bytesArrived(PROJECT, "t1");
    await first.bytesArrived(PROJECT, "t2");

    // A restart empties the blob store: what was kept is what the version is written from.
    project.arrived.clear();
    const second = project.start();
    await second.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEWER);
  });

  it("is what an edit to the asset brought, over what a whole file left held at its path", async () => {
    // A Studio back from offline sent the file whole, small enough to travel inside the edit, so
    // the authority holds it. Then somebody replaces the image online. What was held is no longer
    // the asset's content: written with every version, it put the old bytes back over the new.
    const project = await arrange();
    const server = project.start();
    await server.intent(PROJECT, put(inline(NEW)));
    await server.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEW);

    project.arrived.set("t2", NEWER);
    await server.intent(PROJECT, replace("t2", "newer"));
    await server.bytesArrived(PROJECT, "t2");
    await server.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEWER);
    expect((await server.current(PROJECT, CONTENT))?.content).toBeUndefined();

    // And it stays so through the versions after it.
    await server.intent(PROJECT, replace("t3", "newest"));
    await server.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEWER);
  });

  it("is what an edit to the asset brought, after a restart that applies both again", async () => {
    const project = await arrange();
    const first = project.start();
    project.arrived.set("t2", NEWER);
    await first.intent(PROJECT, put(inline(NEW)));
    await first.intent(PROJECT, replace("t2", "newer"));
    await first.bytesArrived(PROJECT, "t2");

    const second = project.start();
    await second.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEWER);
    await second.intent(PROJECT, replace("t3", "newest"));
    await second.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEWER);
  });

  it("is the whole file sent last, over a transfer an earlier edit named", async () => {
    // The transfer is still owed when a later edit puts the file inside itself. Written after the
    // files the authority holds, the older bytes landed on top.
    const project = await arrange();
    const server = project.start();
    project.arrived.set("t1", NEW);
    await server.intent(PROJECT, replace("t1", "new"));
    await server.bytesArrived(PROJECT, "t1");
    await server.intent(PROJECT, put(inline(NEWER)));
    await server.snapshot(PROJECT);
    expect(await project.saved(CONTENT)).toEqual(NEWER);
  });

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

describe("a save of a replaced image that does not finish", () => {
  // A version holds an image's record and its bytes, and they are written one after the other.
  // Whatever stops a save between the two, the repository must not be left with the new record
  // over the old bytes, nor the other way about - and must have both once a save does finish.

  it("puts nothing of it in the repository when the push does not get there, and all of it on the next pass", async () => {
    const project = await arrange();
    const cloned = await withRepository(project);
    const server = project.start();
    project.arrived.set("t1", NEW);
    await server.intent(PROJECT, replace("t1", "new"));
    await server.bytesArrived(PROJECT, "t1");

    repository.refusals = 1;
    await expect(server.snapshot(PROJECT)).rejects.toThrow("the push did not get there");
    expect(await cloned(CONTENT)).toEqual(OLD);
    expect(records(await cloned(RECORDS))).toMatchObject(record("old"));
    // Still owed, and still kept: the save that failed held nothing.
    expect([...project.kept.keys()]).toEqual(["t1"]);

    // And nobody has to ask for it again: the next pass over the projects saves it.
    project.clock.now = 10 * 60_000;
    await server.tick();
    expect(await cloned(CONTENT)).toEqual(NEW);
    expect(records(await cloned(RECORDS))).toMatchObject(record("new"));
  });

  it("saves both after a server that stopped once it had written the record", async () => {
    const project = await arrange();
    const cloned = await withRepository(project);
    const first = project.start();
    project.arrived.set("t1", NEW);
    await first.intent(PROJECT, replace("t1", "new"));
    await first.bytesArrived(PROJECT, "t1");
    // What a process leaves that ends between the record and the bytes: the record in the working
    // copy, the marker that called the copy whole taken away, and nothing committed.
    await writeFile(join(project.copy, RECORDS), JSON.stringify(record("new")));
    await rm(`${project.copy}.ready`);

    // The next process: the same database and the same kept bytes; the blob store starts empty.
    project.arrived.clear();
    const second = project.start();
    expect((await second.snapshot(PROJECT)).revision).toBeDefined();
    // Had the copy been taken as it was left, the record would have looked saved already, only
    // the bytes would have been committed, and the repository would hold them under the old record.
    expect(await cloned(CONTENT)).toEqual(NEW);
    expect(records(await cloned(RECORDS))).toMatchObject(record("new"));
  });

  it("saves both after a server that stopped once it had written the record and the bytes", async () => {
    const project = await arrange();
    const cloned = await withRepository(project);
    const first = project.start();
    project.arrived.set("t1", NEW);
    await first.intent(PROJECT, replace("t1", "new"));
    await first.bytesArrived(PROJECT, "t1");
    await writeFile(join(project.copy, RECORDS), JSON.stringify(record("new")));
    await writeFile(join(project.copy, CONTENT), NEW);
    await rm(`${project.copy}.ready`);

    project.arrived.clear();
    const second = project.start();
    // Had the copy been taken as it was left, there would have been nothing to write and so no
    // version: the edit counted as saved, and in no repository.
    expect((await second.snapshot(PROJECT)).revision).toBeDefined();
    expect(await cloned(CONTENT)).toEqual(NEW);
    expect(records(await cloned(RECORDS))).toMatchObject(record("new"));
  });

  it("puts nothing of it in the repository when its bytes cannot be written, and all of it the next time", async () => {
    // The bytes are written after the record, so a save that ends on them has the record in its
    // working copy already.
    const project = await arrange();
    const cloned = await withRepository(project);
    const server = project.start();
    project.arrived.set("t1", NEW);
    await server.intent(PROJECT, replace("t1", "new"));
    await server.bytesArrived(PROJECT, "t1");

    project.faults.bytes = 1;
    await expect(server.snapshot(PROJECT)).rejects.toThrow("the disk gave out");
    expect(await cloned(CONTENT)).toEqual(OLD);
    expect(records(await cloned(RECORDS))).toMatchObject(record("old"));

    // Had the copy been kept after that, the record would have looked saved already.
    expect((await server.snapshot(PROJECT)).revision).toBeDefined();
    expect(await cloned(CONTENT)).toEqual(NEW);
    expect(records(await cloned(RECORDS))).toMatchObject(record("new"));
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
