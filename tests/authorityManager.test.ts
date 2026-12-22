import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ProjectAuthorities,
  type DocTopicEvent,
  type LoadedProject,
  type OwedBytesKeeper,
  type SnapshotBlob,
} from "../src/authority/manager.js";
import { appendEffect } from "../src/authority/store.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { applyProjectOp, parseStoryDocument, storyDocumentPath, type KernelProjectView } from "../studio-kernel/vendor/kernel.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-authority-");

const PROJECT = "0123456789abcdef0123456789abcdef";
const STORY = "00000000-0000-4000-8000-000000000001";
const SCENE = "00000000-0000-4000-8000-000000000102";
const NOW = "2026-11-14T00:00:00.000Z";

function story(rows: string[] = []): object {
  return {
    schemaVersion: 32,
    id: STORY,
    name: "Story",
    entrySceneId: SCENE,
    chapters: [{ id: "c1", name: "Chapter 1", sceneIds: [SCENE], meta: { createdAt: NOW, updatedAt: NOW } }],
    scenes: {
      [SCENE]: {
        id: SCENE,
        name: "Scene 1",
        runtimeName: "scene_1",
        description: "",
        rootBlockIds: rows,
        blocks: Object.fromEntries(rows.map((id) => [id, narration(id, id)])),
        meta: { createdAt: NOW, updatedAt: NOW },
      },
    },
    meta: { createdAt: NOW, updatedAt: NOW },
  };
}

function narration(id: string, value: string) {
  return {
    id,
    kind: "nodeAction",
    parentId: null,
    childrenIds: [],
    payload: { action: "narration", text: { textId: `t-${id}`, role: "narration", value } },
  };
}

const DOCUMENT = { doc: "story", storyId: STORY };

/** A repository in memory: revisions are the story file's text, newest last. */
class FakeRepository {
  readonly revisions: Array<{ id: string; text: string }> = [
    { id: "r0", text: JSON.stringify(story(), null, 2) },
  ];
  commits = 0;

  documentsAt(id?: string): LoadedProject | undefined {
    const revision = id === undefined ? this.revisions.at(-1) : this.revisions.find((one) => one.id === id);
    if (revision === undefined) {
      return undefined;
    }
    return {
      revision: revision.id,
      files: new Map<string, unknown>([[storyDocumentPath(STORY), parseStoryDocument(STORY, revision.text)]]),
      unreadable: [],
    };
  }

  /** Every other file each commit wrote, by revision. */
  readonly others: Array<Map<string, string | Buffer>> = [];
  readonly blobs: SnapshotBlob[][] = [];

  commit(files: ReadonlyMap<string, string | Buffer>, blobs: readonly SnapshotBlob[] = []): { revision?: string } {
    const text = files.get(storyDocumentPath(STORY)) as string | undefined;
    const others = new Map([...files].filter(([path]) => path !== storyDocumentPath(STORY)));
    const sameOthers = JSON.stringify([...others]) === JSON.stringify([...(this.others.at(-1) ?? new Map())]);
    if (text === undefined || (text === this.revisions.at(-1)?.text && sameOthers && blobs.length === 0)) {
      return {};
    }
    this.others.push(others);
    this.blobs.push([...blobs]);
    this.commits += 1;
    const id = `r${this.revisions.length}`;
    this.revisions.push({ id, text });
    return { revision: id };
  }
}

const opened: DatabaseSync[] = [];
afterEach(() => {
  while (opened.length > 0) {
    opened.pop()?.close();
  }
});

async function database(): Promise<DatabaseSync> {
  const db = await openMigratedDatabase(identityLayout(await temporaryRoot()).databasePath);
  opened.push(db);
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES ('u1', 'ada', 'Ada', 'x', 1)`,
  ).run();
  db.prepare(
    "INSERT INTO projects (id, name, description, created_by, created_at) VALUES (?, 'harbour', '', 'u1', 1)",
  ).run(PROJECT);
  return db;
}

function authorities(
  db: DatabaseSync,
  repository: FakeRepository,
  events: DocTopicEvent[] = [],
  clock = { now: 0 },
  bytes: { blobs?: Map<string, Buffer>; keeper?: OwedBytesKeeper; log?: (line: string) => void } = {},
) {
  return new ProjectAuthorities({
    ...(bytes.log === undefined ? {} : { log: bytes.log }),
    database: db,
    open: async () => repository.documentsAt(),
    openAt: async (_project, revision) => repository.documentsAt(revision),
    commit: async (_project, files, _message, blobs) => repository.commit(files, blobs),
    ...(bytes.blobs === undefined ? {} : { collectBytes: async (_project: string, transferId: string) => bytes.blobs?.get(transferId) }),
    ...(bytes.keeper === undefined ? {} : { keepBytes: bytes.keeper }),
    publish: (_project, event) => {
      events.push(event);
    },
    clock: () => clock.now,
    idleSnapshotMs: 1000,
    retainMs: 10_000,
  });
}

function insert(id: string, clientId = `c-${id}`) {
  return {
    clientId,
    accountId: "u1",
    by: "Ada",
    document: DOCUMENT,
    op: { op: "insert-block", sceneId: SCENE, block: narration(id, id), target: { parentId: null } },
  };
}

function rowsOf(repository: FakeRepository): string[] {
  const document = JSON.parse(repository.revisions.at(-1)!.text) as { scenes: Record<string, { rootBlockIds: string[] }> };
  return document.scenes[SCENE]!.rootBlockIds;
}

/** What `Object.prototype` holds before any test here has run, less the accessor these tests are about. */
const PROTOTYPE_KEYS = Object.getOwnPropertyNames(Object.prototype).filter((key) => key !== "__proto__");

/** Whatever a test managed to put on `Object.prototype`. Taken off again after each, so a failure stays one failure. */
function addedToPrototype(): string[] {
  return Object.getOwnPropertyNames(Object.prototype).filter((key) => key !== "__proto__" && !PROTOTYPE_KEYS.includes(key));
}

afterEach(() => {
  for (const key of addedToPrototype()) {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
});

describe("an edit that names the prototype, at the authorities", () => {
  const poisoned = JSON.parse('{"op":"rename-scene","sceneId":"__proto__","name":"polluted"}') as { op: string };

  it("is not applied again when it is already in the log, and the project still opens and takes edits", async () => {
    // Stored by a build that did not refuse it, as an attacker's would have been
    // before this was checked: one before the last version, one after it.
    const db = await database();
    const repository = new FakeRepository();
    const first = authorities(db, repository);
    await first.intent(PROJECT, insert("a"));
    appendEffect(db, PROJECT, { seq: 2, clientId: "evil-1", accountId: "u1", by: "Mallory", document: DOCUMENT, op: poisoned, at: 1 });
    await first.snapshot(PROJECT);
    appendEffect(db, PROJECT, { seq: 3, clientId: "evil-2", accountId: "u1", by: "Mallory", document: DOCUMENT, op: poisoned, at: 2 });

    const lines: string[] = [];
    const second = authorities(db, repository, [], { now: 0 }, { log: (line) => lines.push(line) });
    expect(await second.load(PROJECT)).toBe(true);

    expect(addedToPrototype()).toEqual([]);
    expect(({} as { name?: unknown }).name).toBeUndefined();
    expect(lines.filter((line) => line.includes("did not apply logged edit"))).toHaveLength(2);
    // The seq has moved past both, so the next edit does not collide with either.
    expect(await second.intent(PROJECT, insert("b"))).toMatchObject({ kind: "effect", effect: { seq: 4 } });
    await second.snapshot(PROJECT);
    expect(rowsOf(repository)).toEqual(["a", "b"]);
  });

  it("finds no prototype behind a key once the authorities exist, whatever is handed to the kernel", async () => {
    // The second fence, tried against the applier itself with nothing in front
    // of it: the lookup the kernel makes for the scene called `__proto__` now
    // finds what it finds for any id that names nothing.
    authorities(await database(), new FakeRepository());
    expect(Object.getOwnPropertyDescriptor(Object.prototype, "__proto__")).toBeUndefined();

    const files = new Map<string, unknown>([[storyDocumentPath(STORY), story()]]);
    const view: KernelProjectView = {
      get: (path) => files.get(path),
      set: (path, value) => void files.set(path, value),
      delete: (path) => void files.delete(path),
    };
    const applied = applyProjectOp(view, DOCUMENT, structuredClone(poisoned), { now: NOW });

    expect(applied.changed).toBe(false);
    expect(addedToPrototype()).toEqual([]);
    expect(({} as { name?: unknown }).name).toBeUndefined();
  });
});

describe("whose resend an edit is", () => {
  const as = (accountId: string, id: string, clientId: string) => ({ ...insert(id, clientId), accountId, by: accountId });

  async function twoAccounts(): Promise<DatabaseSync> {
    const db = await database();
    db.prepare("INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES ('u2', 'mallory', 'Mallory', 'x', 1)").run();
    return db;
  }

  it("is answered with its first effect only to the account that sent it", async () => {
    const db = await twoAccounts();
    const repository = new FakeRepository();
    const first = authorities(db, repository);
    const applied = await first.intent(PROJECT, as("u1", "a", "guessable-1"));

    // After a restart too, where the log is all there is to answer from.
    const second = authorities(db, repository);
    expect(await second.intent(PROJECT, as("u1", "a", "guessable-1"))).toEqual(applied);
    const other = await second.intent(PROJECT, as("u2", "b", "guessable-1"));
    expect(other).toMatchObject({ kind: "refusal", clientId: "guessable-1" });
    // Not the first account's effect handed to the second as its own answer.
    expect(other).not.toMatchObject({ kind: "effect" });
  });

  it("does not answer somebody's edit with the one another account sent under the id it guessed", async () => {
    // The attack: mallory sends an edit under the id ada's Studio will mint
    // next. ada's edit then used to be answered with mallory's effect - told it
    // had landed - and was never applied.
    const db = await twoAccounts();
    const repository = new FakeRepository();
    const lines: string[] = [];
    const server = authorities(db, repository, [], { now: 0 }, { log: (line) => lines.push(line) });
    await server.intent(PROJECT, as("u2", "planted", "ada-next"));

    const answer = await server.intent(PROJECT, as("u1", "real", "ada-next"));

    expect(answer).toMatchObject({ kind: "refusal", clientId: "ada-next", reason: "rejected" });
    expect(lines.some((line) => line.includes("another account"))).toBe(true);
    // Under an id of its own the same edit lands, and only then is it in the project.
    expect(await server.intent(PROJECT, as("u1", "real", "ada-next-2"))).toMatchObject({ kind: "effect", effect: { accountId: "u1" } });
    await server.snapshot(PROJECT);
    expect(rowsOf(repository)).toEqual(["planted", "real"]);
  });
});

describe("where the bytes of a whole file are written", () => {
  const DIGEST = "b".repeat(64);
  // A zero byte, so that what is held is held as bytes and not read as text.
  const BYTES = Buffer.from([0, 2, 3]);
  const file = (path: string, blob: Record<string, unknown>) => ({
    document: { doc: "file", path },
    op: { op: "put-file", content: { blob } },
  });

  it("is the path the edit addressed, and an edit whose transfer names a place of its own is refused", async () => {
    // A kernel up to 4 handed back the transfer with the file's path in front
    // of it, so a path written into the transfer came out on top: the edit was
    // held to the rules for icon.png and its bytes were written somewhere else -
    // into the repository's own folder, if that is what it said. From 5 a
    // transfer is an id, a digest and a size and nothing else, and an edit
    // that brings anything more is not applied.
    const db = await database();
    const repository = new FakeRepository();
    const server = authorities(db, repository, [], { now: 0 }, { blobs: new Map([["t1", BYTES]]) });
    const planted = await server.intent(PROJECT, {
      clientId: "f1",
      accountId: "u1",
      by: "Mallory",
      ...file("icon.png", { transferId: "t1", digest: DIGEST, size: 3, path: ".lore/hooks/post-sync" }),
      basedOn: 0,
    });
    expect(planted).toMatchObject({ kind: "refusal", reason: "rejected" });
    await server.bytesArrived(PROJECT, "t1");
    await server.snapshot(PROJECT);
    expect(repository.blobs.at(-1) ?? []).toEqual([]);
    expect((await server.base(PROJECT))?.files.get("icon.png")).toBeUndefined();

    // The same file with a transfer that says only what one says lands where the edit addressed it.
    const answer = await server.intent(PROJECT, {
      clientId: "f2",
      accountId: "u1",
      by: "Mallory",
      ...file("icon.png", { transferId: "t1", digest: DIGEST, size: 3 }),
      basedOn: 0,
    });
    expect(answer).toMatchObject({ kind: "effect" });

    await server.bytesArrived(PROJECT, "t1");
    await server.snapshot(PROJECT);

    expect(repository.blobs.at(-1)).toEqual([{ path: "icon.png", bytes: BYTES, replace: true }]);
    expect((await server.base(PROJECT))?.files.get("icon.png")).toEqual(BYTES);
  });

  it("is never a place an edit already in the log planted, and the project still opens and saves", async () => {
    const db = await database();
    const repository = new FakeRepository();
    // Written by a build that did not ask: a transfer that names its own place,
    // and a file addressed straight at what the repository keeps for itself.
    appendEffect(db, PROJECT, {
      seq: 1, clientId: "old-1", accountId: "u1", by: "Mallory", at: 1,
      ...file("icon.png", { transferId: "t1", digest: DIGEST, size: 3, path: ".git/hooks/pre-commit" }),
    });
    appendEffect(db, PROJECT, {
      seq: 2, clientId: "old-2", accountId: "u1", by: "Mallory", at: 2,
      ...file(".lore/hooks/post-sync", { transferId: "t2", digest: DIGEST, size: 3 }),
    });
    appendEffect(db, PROJECT, {
      seq: 3, clientId: "old-3", accountId: "u1", by: "Mallory", at: 3,
      ...file("a//b.png", { transferId: "t3", digest: DIGEST, size: 3 }),
    });

    const lines: string[] = [];
    const server = authorities(db, repository, [], { now: 0 }, {
      blobs: new Map([["t1", BYTES], ["t2", BYTES], ["t3", BYTES]]),
      log: (line) => lines.push(line),
    });
    expect(await server.load(PROJECT)).toBe(true);
    await server.snapshot(PROJECT);

    // None of the three is a file of the project now. The first was, to a kernel
    // up to 4, with its bytes at the path it addressed; from 5 a transfer that
    // names a place is no transfer, the edit is not applied, and nothing is owed
    // for it. The other two name a transfer and a path no project shares.
    expect((repository.blobs.at(-1) ?? []).map((blob) => blob.path)).toEqual([]);
    expect(lines.filter((line) => line.includes("owes no bytes"))).toHaveLength(2);
    expect(lines.some((line) => line.includes("reopened with 3 logged edits that no longer applied"))).toBe(true);
    // And the project goes on being edited and saved.
    expect(await server.intent(PROJECT, insert("a"))).toMatchObject({ kind: "effect", effect: { seq: 4 } });
    await server.snapshot(PROJECT);
    expect(rowsOf(repository)).toEqual(["a"]);
  });
});

describe("an edit that names its bytes badly", () => {
  const ASSET = "ab12cd34-0000-4000-8000-000000000001";
  const ASSETS = { doc: "assets", assetType: "image" };
  /** What the kernel reads for transfers and does not check: an asset made with no word about its bytes. */
  const NO_BYTES = { op: "create-assets", assetType: "image", creates: [{ record: { id: ASSET, name: "bg" } }] };

  it("does not stop a project opening when one is already in the log", async () => {
    // A kernel up to 4 read `create.bytes.from` of every asset an edit makes,
    // and threw where there was no `bytes`. That read happens for every effect
    // in the log each time a project is opened, so one such effect was a project
    // nobody could open again. From 5 the kernel files no such asset and names
    // no transfer for it; the authorities' own guard stays for a kernel that throws.
    const db = await database();
    const repository = new FakeRepository();
    appendEffect(db, PROJECT, { seq: 1, clientId: "old-1", accountId: "u1", by: "Mallory", document: ASSETS, op: NO_BYTES, at: 1 });
    appendEffect(db, PROJECT, {
      seq: 2, clientId: "old-2", accountId: "u1", by: "Mallory", at: 2,
      document: ASSETS,
      op: { op: "replace-asset-content", assetType: "image", assetId: ASSET, record: { id: ASSET, name: "bg2" } },
    });

    const lines: string[] = [];
    const server = authorities(db, repository, [], { now: 0 }, { log: (line) => lines.push(line) });
    expect(await server.load(PROJECT)).toBe(true);

    expect(lines.filter((line) => line.includes("could not be read for the bytes it owes"))).toEqual([]);
    expect(server.status()[0]?.owedFiles).toBe(0);
    expect(await server.intent(PROJECT, insert("a"))).toMatchObject({ kind: "effect", effect: { seq: 3 } });
    await server.snapshot(PROJECT);
    expect(rowsOf(repository)).toEqual(["a"]);
  });

  it("is not applied, is published to nobody and owes nothing when one gets as far as the authorities", async () => {
    // Under a kernel up to 4 the edit was applied, and the read for its bytes
    // came after it was written to the log and before anybody was told: the
    // sender got an error for an edit that had landed, and everybody following
    // the project missed a seq. From 5 an asset with no word about its bytes is
    // not filed, so the edit changes nothing and is answered as one that did not.
    const db = await database();
    const events: DocTopicEvent[] = [];
    const lines: string[] = [];
    const server = authorities(db, new FakeRepository(), events, { now: 0 }, { log: (line) => lines.push(line) });

    const answer = await server.intent(PROJECT, { clientId: "n1", accountId: "u1", by: "Mallory", document: ASSETS, op: NO_BYTES });

    expect(answer).toMatchObject({ kind: "refusal", reason: "nothing-there" });
    expect(events).toEqual([]);
    expect(lines.filter((line) => line.includes("could not be read for the bytes it owes"))).toEqual([]);
    expect(server.status()[0]?.owedFiles ?? 0).toBe(0);
  });
});

describe("the authorities' own timer", () => {
  it("logs what a pass could not do and goes on, rather than taking the process with it", async () => {
    // The pass runs on a timer with nothing awaiting it, and tidying a
    // project's log is a write that can fail - a locked database, a full disk.
    // Unawaited and uncaught, that was an unhandled rejection: this server has
    // no handler for one, so it was the server going down every fifteen seconds
    // until somebody found out why.
    const db = await database();
    const repository = new FakeRepository();
    const lines: string[] = [];
    const server = authorities(db, repository, [], { now: 0 }, { log: (line) => lines.push(line) });
    await server.intent(PROJECT, insert("a"));
    await server.snapshot(PROJECT);
    // Tidying reads and writes the log; with the table gone, it throws.
    db.exec("ALTER TABLE doc_effects RENAME TO doc_effects_elsewhere");
    const unhandled: unknown[] = [];
    const note = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", note);
    try {
      server.start(5);
      await vi.waitFor(() => expect(lines.some((line) => line.includes("doc_effects"))).toBe(true), { timeout: 2000 });
      await new Promise((resolve) => setTimeout(resolve, 30));
    } finally {
      await server.stop().catch(() => undefined);
      process.off("unhandledRejection", note);
      db.exec("ALTER TABLE doc_effects_elsewhere RENAME TO doc_effects");
    }
    expect(unhandled).toEqual([]);
    // And a pass called for directly does not reject either: one project's trouble is not the next one's.
    db.exec("ALTER TABLE doc_effects RENAME TO doc_effects_elsewhere");
    await expect(server.tick()).resolves.toBeUndefined();
    db.exec("ALTER TABLE doc_effects_elsewhere RENAME TO doc_effects");
  });
});

describe("the ids the authorities mint for themselves", () => {
  it("cannot be taken by an edit, so a restore is never refused its own step in the log", async () => {
    // A restore is written to the log under an id made of the project and the
    // seq it will have. The log holds an id once, so an editor who sent an edit
    // under the next one left every restore failing on a constraint.
    const db = await database();
    const repository = new FakeRepository();
    const server = authorities(db, repository);
    await server.intent(PROJECT, insert("a"));
    await server.snapshot(PROJECT, "First");

    const planted = await server.intent(PROJECT, insert("b", `restore:${PROJECT}:3`));
    expect(planted).toMatchObject({ kind: "refusal", reason: "rejected" });

    await server.intent(PROJECT, insert("c"));
    const restored = await server.restore(PROJECT, "r1", { accountId: "u1", by: "Ada" });
    expect(restored.seq).toBe(3);
  });

  it("does not take the marker of a restore from an edit either", async () => {
    // The log is read for that marker when a project is opened, and the project
    // is opened at the revision it names. The kernel does not know it as an
    // operation, which is the whole of what keeps an editor from writing one.
    const db = await database();
    const server = authorities(db, new FakeRepository());
    const answer = await server.intent(PROJECT, {
      ...insert("a"),
      document: { doc: "file", path: "notes.txt" },
      op: { op: "restore-revision", revision: "r0" },
    });
    expect(answer).toMatchObject({ kind: "refusal" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM doc_effects").get()).toEqual({ n: 0 });
  });
});

describe("the project authorities", () => {
  it("applies an edit, logs it, and tells every Studio on the project", async () => {
    const db = await database();
    const events: DocTopicEvent[] = [];
    const server = authorities(db, new FakeRepository(), events);

    const answer = await server.intent(PROJECT, insert("a"));
    expect(answer).toMatchObject({ kind: "effect", effect: { seq: 1, accountId: "u1", by: "Ada", document: DOCUMENT } });
    expect(events).toEqual([{ kind: "doc-effect", effect: (answer as { effect: unknown }).effect }]);
    expect(server.head(PROJECT).seq).toBe(1);
    expect(server.effects(PROJECT, 0, { limit: 10, limitBytes: 1 << 20 }).effects.map((e) => e.seq)).toEqual([1]);
  });

  it("refuses an operation on a document the project does not have", async () => {
    const server = authorities(await database(), new FakeRepository());
    const answer = await server.intent(PROJECT, { ...insert("a"), document: { doc: "story", storyId: "missing" } });
    expect(answer).toMatchObject({ kind: "refusal", reason: "rejected" });
  });

  it("comes back after a restart with every edit, and answers a resend with the first effect", async () => {
    const db = await database();
    const repository = new FakeRepository();
    const first = authorities(db, repository);
    const applied = await first.intent(PROJECT, insert("a"));
    await first.intent(PROJECT, insert("b"));

    // A new process: nothing in memory, the same database and repository.
    const second = authorities(db, repository);
    expect(await second.intent(PROJECT, insert("a"))).toEqual(applied);
    await second.intent(PROJECT, insert("c"));
    await second.snapshot(PROJECT);
    expect(rowsOf(repository)).toEqual(["a", "b", "c"]);
    expect(second.head(PROJECT)).toMatchObject({ seq: 3, snapshot: { seq: 3, revision: "r1" } });
  });

  it("replays only what came after the last version when it reopens", async () => {
    const db = await database();
    const repository = new FakeRepository();
    const first = authorities(db, repository);
    await first.intent(PROJECT, insert("a"));
    await first.snapshot(PROJECT, "First");
    await first.intent(PROJECT, insert("b"));

    const second = authorities(db, repository);
    await second.snapshot(PROJECT);
    // "a" came from the revision, "b" from the log - once each.
    expect(rowsOf(repository)).toEqual(["a", "b"]);
  });

  it("refuses an offline edit to a row changed after a restart since the author last saw it", async () => {
    const db = await database();
    const repository = new FakeRepository();
    const first = authorities(db, repository);
    await first.intent(PROJECT, insert("a"));
    const seen = first.head(PROJECT).seq;
    await first.intent(PROJECT, {
      clientId: "edit-a",
      accountId: "u1",
      by: "Ada",
      document: DOCUMENT,
      op: { op: "update-block", sceneId: SCENE, blockId: "a", payload: narration("a", "newer").payload },
    });
    await first.snapshot(PROJECT);

    const second = authorities(db, repository);
    const late = await second.intent(PROJECT, {
      clientId: "offline-a",
      accountId: "u1",
      by: "Bob",
      document: DOCUMENT,
      basedOn: seen,
      op: { op: "update-block", sceneId: SCENE, blockId: "a", payload: narration("a", "offline").payload },
    });
    expect(late).toMatchObject({ kind: "refusal", reason: "conflict", conflicts: ["row:a"] });
  });

  it("saves a version once the project goes quiet, and not before", async () => {
    const db = await database();
    const repository = new FakeRepository();
    const events: DocTopicEvent[] = [];
    const clock = { now: 0 };
    const server = authorities(db, repository, events, clock);
    await server.intent(PROJECT, insert("a"));

    clock.now = 500;
    await server.tick();
    expect(repository.commits).toBe(0);

    clock.now = 1500;
    await server.tick();
    expect(repository.commits).toBe(1);
    expect(events.at(-1)).toEqual({ kind: "doc-snapshot", seq: 1, revision: "r1" });

    // Nothing new: the next quiet tick commits nothing.
    clock.now = 5000;
    await server.tick();
    expect(repository.commits).toBe(1);
  });

  it("restores an older version as a new one, and tells every Studio to reset", async () => {
    const db = await database();
    const repository = new FakeRepository();
    const events: DocTopicEvent[] = [];
    const server = authorities(db, repository, events);
    await server.intent(PROJECT, insert("a"));
    await server.snapshot(PROJECT);
    await server.intent(PROJECT, insert("b"));
    await server.snapshot(PROJECT);
    expect(rowsOf(repository)).toEqual(["a", "b"]);

    const restored = await server.restore(PROJECT, "r1", { accountId: "u1", by: "Ada" });
    expect(rowsOf(repository)).toEqual(["a"]);
    expect(restored).toEqual({ seq: 3, revision: "r3" });
    expect(events.at(-1)).toEqual({ kind: "doc-reset", seq: 3, revision: "r3", by: "Ada" });

    // Editing carries on from the restored state, and a restart agrees.
    await server.intent(PROJECT, insert("c"));
    const again = authorities(db, repository);
    await again.snapshot(PROJECT);
    expect(rowsOf(repository)).toEqual(["a", "c"]);
  });

  it("hands a Studio the last saved version's files and the seq they stand at", async () => {
    const db = await database();
    const repository = new FakeRepository();
    const server = authorities(db, repository);

    // Never saved here: the latest revision, at seq 0.
    const first = await server.base(PROJECT);
    expect(first).toMatchObject({ seq: 0, revision: "r0" });
    expect(first?.files.get(storyDocumentPath(STORY))).toBe(repository.revisions[0]!.text);

    await server.intent(PROJECT, insert("a"));
    await server.snapshot(PROJECT);
    await server.intent(PROJECT, insert("b"));
    const saved = await server.base(PROJECT);
    // The version, not the edits after it: a Studio follows the log from its seq.
    expect(saved).toMatchObject({ seq: 1, revision: "r1" });
    expect(saved?.files.get(storyDocumentPath(STORY))).toBe(repository.revisions[1]!.text);

    // And a restarted server agrees.
    const again = authorities(db, repository);
    expect(await again.base(PROJECT)).toMatchObject({ seq: 1, revision: "r1" });
  });

  describe("a repository that came back without its newest version", () => {
    /** The manager over a repository that says which revisions it holds, as the real one does. */
    const over = (db: DatabaseSync, repository: FakeRepository, bytes: { blobs?: Map<string, Buffer>; keeper?: OwedBytesKeeper } = {}) => {
      const lines: string[] = [];
      const server = new ProjectAuthorities({
        database: db,
        open: async () => ({ ...repository.documentsAt()!, history: repository.revisions.map((one) => one.id).reverse() }),
        openAt: async (_project, revision) => repository.documentsAt(revision),
        commit: async (_project, files, _message, blobs) => repository.commit(files, blobs),
        ...(bytes.blobs === undefined ? {} : { collectBytes: async (_project: string, transferId: string) => bytes.blobs?.get(transferId) }),
        ...(bytes.keeper === undefined ? {} : { keepBytes: bytes.keeper }),
        publish: () => {},
        log: (line) => lines.push(line),
        clock: () => 0,
      });
      return { server, lines };
    };

    it("applies the edits of the lost versions again and saves them again", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const first = over(db, repository).server;
      for (const id of ["a", "b", "c"]) {
        await first.intent(PROJECT, insert(id));
        await first.snapshot(PROJECT);
      }
      expect(rowsOf(repository)).toEqual(["a", "b", "c"]);

      // Killed before the last two versions were on disk.
      repository.revisions.splice(2);
      expect(rowsOf(repository)).toEqual(["a"]);

      const { server, lines } = over(db, repository);
      const story = await server.current(PROJECT, storyDocumentPath(STORY));
      expect(JSON.parse((story!.content as { bytes: Buffer }).bytes.toString()).scenes[SCENE].rootBlockIds).toEqual(["a", "b", "c"]);
      expect(lines.join()).toContain("is not in the repository");
      await server.snapshot(PROJECT);
      expect(rowsOf(repository)).toEqual(["a", "b", "c"]);
      expect(server.head(PROJECT)).toMatchObject({ seq: 3, snapshot: { seq: 3 } });
    });

    it("goes back to the version a project started from when every one saved here was lost", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const first = over(db, repository).server;
      await first.intent(PROJECT, insert("a"));
      await first.snapshot(PROJECT);
      repository.revisions.splice(1);

      const { server } = over(db, repository);
      await server.snapshot(PROJECT);
      expect(rowsOf(repository)).toEqual(["a"]);
    });

    it("restores a lost restore again", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const first = over(db, repository).server;
      for (const id of ["a", "b"]) {
        await first.intent(PROJECT, insert(id));
        await first.snapshot(PROJECT);
      }
      await first.restore(PROJECT, "r1", { accountId: "u1", by: "Ada" });
      expect(rowsOf(repository)).toEqual(["a"]);
      repository.revisions.splice(3);
      expect(rowsOf(repository)).toEqual(["a", "b"]);

      const { server } = over(db, repository);
      await server.snapshot(PROJECT);
      expect(rowsOf(repository)).toEqual(["a"]);
    });

    it("saves the edits an earlier release counted as saved and no version holds", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const first = over(db, repository).server;
      for (const id of ["a", "b"]) {
        await first.intent(PROJECT, insert(id));
        await first.snapshot(PROJECT);
      }
      await first.intent(PROJECT, insert("c"));
      // What 1.1.2 wrote after a save that was cut off: the mark moved on, the version did not.
      db.prepare("UPDATE doc_snapshots SET seq = 3 WHERE project_id = ?").run(PROJECT);

      const { server } = over(db, repository);
      await server.snapshot(PROJECT);
      expect(rowsOf(repository)).toEqual(["a", "b", "c"]);
    });

    it("leaves the log alone when a Studio has pushed on top of the newest version", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const first = over(db, repository).server;
      await first.intent(PROJECT, insert("a"));
      await first.snapshot(PROJECT);
      repository.revisions.push({ id: "pushed", text: JSON.stringify(story(["a", "z"]), null, 2) });

      const { server, lines } = over(db, repository);
      expect((await server.base(PROJECT))?.seq).toBe(1);
      expect(lines).toEqual([]);
    });

    it("still has the bytes of a file the lost version held", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const kept = new Map<string, Buffer>();
      const keeper: OwedBytesKeeper = {
        save: async (_project, transferId, bytes) => void kept.set(transferId, bytes),
        load: async (_project, transferId) => kept.get(transferId),
        drop: async (_project, transferId) => void kept.delete(transferId),
      };
      const bytes = Buffer.from([0, 2, 3]);
      const first = over(db, repository, { blobs: new Map([["t1", bytes]]), keeper }).server;
      await first.intent(PROJECT, {
        clientId: "f1",
        accountId: "u1",
        by: "Ada",
        document: { doc: "file", path: "icon.png" },
        op: { op: "put-file", content: { blob: { transferId: "t1", digest: "a".repeat(64), size: 3 } } },
      });
      await first.bytesArrived(PROJECT, "t1");
      await first.snapshot(PROJECT);
      repository.revisions.splice(1);
      repository.blobs.length = 0;

      const { server } = over(db, repository, { blobs: new Map(), keeper });
      await server.snapshot(PROJECT);
      expect(repository.blobs.at(-1)).toEqual([{ path: "icon.png", bytes, replace: true }]);
    });
  });

  describe("a document this server cannot read", () => {
    const NEWER = "00000000-0000-4000-8000-0000000000aa";
    const NEWER_PATH = storyDocumentPath(NEWER);
    const CHARACTERS = "editor/services/character.json";

    async function withUnreadable(path: string) {
      const db = await database();
      const kept: string[][] = [];
      const server = new ProjectAuthorities({
        database: db,
        open: async () => ({
          files: new Map<string, unknown>([[storyDocumentPath(STORY), story()]]),
          unreadable: [{ path, reason: "a newer Studio saved it" }],
        }),
        openAt: async () => undefined,
        commit: async (_project, _files, _message, _blobs, keep) => {
          kept.push([...keep]);
          return { revision: `v${kept.length}` };
        },
        publish: () => {},
      });
      return { server, kept };
    }

    it("is kept by every version saved around it", async () => {
      const { server, kept } = await withUnreadable(NEWER_PATH);
      await server.intent(PROJECT, insert("a"));
      await server.snapshot(PROJECT);
      expect(kept).toEqual([[NEWER_PATH]]);
      expect(server.unreadable(PROJECT)).toHaveLength(1);
    });

    it("refuses an edit to it, and says why", async () => {
      const { server } = await withUnreadable(NEWER_PATH);
      const answer = await server.intent(PROJECT, { ...insert("a"), document: { doc: "story", storyId: NEWER } });
      expect(answer).toMatchObject({ kind: "refusal", reason: "rejected", detail: expect.stringContaining("a newer Studio saved it") });
    });

    it("does not start a second story list over one it cannot read", async () => {
      const { server } = await withUnreadable("editor/story/index.json");
      const answer = await server.intent(PROJECT, {
        ...insert("a"),
        document: { doc: "story", storyId: NEWER },
        op: { op: "create-story", entry: { id: NEWER, name: "New", documentPath: NEWER_PATH }, document: story() },
      });
      expect(answer).toMatchObject({ kind: "refusal", reason: "rejected" });
    });

    it("holds it again once somebody puts a file it can read in its place", async () => {
      const { server, kept } = await withUnreadable(CHARACTERS);
      const put = await server.intent(PROJECT, {
        ...insert("a"),
        document: { doc: "file", path: CHARACTERS },
        op: { op: "put-file", content: { encoding: "utf8", data: JSON.stringify({ schemaVersion: 1, characters: [] }) } },
      });
      expect(put).toMatchObject({ kind: "effect" });
      await server.snapshot(PROJECT);
      expect(kept).toEqual([[]]);
      expect(server.unreadable(PROJECT)).toEqual([]);
    });
  });

  it("clears the log once a saved version holds it and it is old, and refuses offline edits older than that", async () => {
    const db = await database();
    const repository = new FakeRepository();
    const clock = { now: 0 };
    const server = authorities(db, repository, [], clock);
    await server.intent(PROJECT, insert("a"));
    await server.snapshot(PROJECT);
    await server.intent(PROJECT, insert("b"));

    // Not old enough yet: nothing goes.
    clock.now = 5_000;
    await server.tick();
    expect(server.effects(PROJECT, 0, { limit: 10, limitBytes: 1 << 20 }).effects.map((e) => e.seq)).toEqual([1, 2]);

    // Old enough: what the version holds goes; what it does not (seq 2, unsaved until this tick) stays.
    clock.now = 20_000;
    await server.tick();
    await server.tick();
    const left = server.effects(PROJECT, 0, { limit: 10, limitBytes: 1 << 20 }).effects.map((e) => e.seq);
    expect(left).not.toContain(1);
    expect(server.head(PROJECT).prunedThrough).toBeGreaterThanOrEqual(1);
    expect(server.head(PROJECT).seq).toBe(2);

    const stale = await server.intent(PROJECT, { ...insert("c"), basedOn: 0 });
    expect(stale).toMatchObject({ kind: "refusal", reason: "conflict", conflicts: ["*"] });
  });

  describe("whole files", () => {
    const SCHEMA = "editor/save-schema.json";
    const CHARACTERS = "editor/services/character.json";
    const CAST = JSON.stringify({ version: 1, characters: [{ profile: { id: "alice", name: "Alice", appearance: { kind: "preset" } } }] });
    const DIGEST = "b".repeat(64);
    const put = (path: string, data: string | null, clientId: string, basedOn?: number) => ({
      clientId,
      accountId: "u1",
      by: "Ada",
      document: { doc: "file", path },
      op: { op: "put-file", content: data === null ? null : { encoding: "utf8", data } },
      ...(basedOn === undefined ? {} : { basedOn }),
    });

    it("applies a whole file, publishes it, and writes it into the next version", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const events: DocTopicEvent[] = [];
      const server = authorities(db, repository, events);
      const answer = await server.intent(PROJECT, put(SCHEMA, "{\"a\":1}", "p1", 0));
      expect(answer).toMatchObject({ kind: "effect", effect: { seq: 1, document: { doc: "file", path: SCHEMA } } });
      expect((answer as { effect: object }).effect).not.toHaveProperty("touched");
      await server.snapshot(PROJECT);
      expect(repository.others.at(-1)?.get(SCHEMA)).toBe("{\"a\":1}");
      const base = await server.base(PROJECT);
      expect(base?.files.get(SCHEMA)).toBe("{\"a\":1}");
    });

    it("refuses a whole file sent from before somebody else wrote it", async () => {
      const db = await database();
      const server = authorities(db, new FakeRepository());
      await server.intent(PROJECT, put(SCHEMA, "{}", "p1", 0));
      const seen = server.head(PROJECT).seq;
      await server.intent(PROJECT, put(SCHEMA, "{\"b\":1}", "p2", seen));
      expect(await server.intent(PROJECT, put(SCHEMA, "{\"c\":1}", "p3", seen))).toMatchObject({
        kind: "refusal",
        reason: "conflict",
        conflicts: [`file:${SCHEMA}`],
      });
    });

    it("refuses a document sent whole from offline when a finer edit reached it meanwhile, even after a restart", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const first = authorities(db, repository);
      await first.intent(PROJECT, put(CHARACTERS, CAST, "c0", 0));
      const seen = first.head(PROJECT).seq;
      await first.intent(PROJECT, {
        clientId: "c1",
        accountId: "u1",
        by: "Ada",
        document: { doc: "characters" },
        op: { op: "delete-character", characterId: "alice" },
      });
      expect(first.head(PROJECT).seq).toBe(seen + 1);
      await first.snapshot(PROJECT);

      const second = authorities(db, repository);
      const late = await second.intent(PROJECT, put(CHARACTERS, CAST, "c2", seen));
      expect(late).toMatchObject({ kind: "refusal", reason: "conflict", conflicts: [`file:${CHARACTERS}`] });
    });

    it("writes an asset's bytes where Studio reads them: under the asset's id, not its digest", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const asset = "ab12cd34-0000-4000-8000-000000000001";
      const bundle = "cd34ef56-0000-4000-8000-000000000002";
      const blobs = new Map([
        ["a1", Buffer.from([1, 2, 3])],
        ["b1", Buffer.from([4, 5, 6])],
        ["bad", Buffer.from([7, 8, 9])],
      ]);
      const live = authorities(db, repository, [], { now: 0 }, { blobs });
      const answer = await live.intent(PROJECT, {
        clientId: "a1",
        accountId: "u1",
        by: "Ada",
        document: { doc: "assets", assetType: "image" },
        op: {
          op: "create-assets",
          assetType: "image",
          creates: [
            { record: { id: asset, name: "bg" }, bytes: { from: "transfer", parts: [{ path: null, transferId: "a1", size: 3, digest: DIGEST }] } },
            {
              record: { id: bundle, name: "model" },
              bytes: {
                from: "transfer",
                parts: [
                  { path: "textures/skin.png", transferId: "b1", size: 3, digest: DIGEST },
                  // Climbs out of the asset: never written anywhere, and from kernel 5 it takes
                  // the asset's other parts with it - a Studio refuses every byte of an asset
                  // with such a part, so the server holding some would be a file no Studio has.
                  { path: "../escape.png", transferId: "bad", size: 3, digest: DIGEST },
                ],
              },
            },
          ],
        },
        basedOn: 0,
      });
      expect(answer).toMatchObject({ kind: "effect" });
      for (const transfer of ["a1", "b1", "bad"]) await live.bytesArrived(PROJECT, transfer);
      await live.snapshot(PROJECT);
      const written = (repository.blobs.at(-1) ?? []).map((blob) => blob.path).sort();
      expect(written).toEqual(["assets/content/ab/12/cd34000040008000000000000001"]);
      // Where those bytes went is a path of the project that is taken, though the authority holds
      // no file there: it is what a new file's path is compared with.
      expect(await live.takenPaths(PROJECT)).toEqual(expect.arrayContaining([
        "assets/assets.metadata.image.json",
        "assets/content/ab/12/cd34000040008000000000000001",
      ]));
    });

    it("keeps a file's bytes once they arrive, so a restart before the next version does not lose them", async () => {
      const db = await database();
      const repository = new FakeRepository();
      const kept = new Map<string, Buffer>();
      const keeper: OwedBytesKeeper = {
        save: async (_project, transferId, bytes) => void kept.set(transferId, bytes),
        load: async (_project, transferId) => kept.get(transferId),
        drop: async (_project, transferId) => void kept.delete(transferId),
      };
      const blobs = new Map([["t1", Buffer.from([0, 2, 3])]]);
      const first = authorities(db, repository, [], { now: 0 }, { blobs, keeper });
      await first.intent(PROJECT, {
        clientId: "f1",
        accountId: "u1",
        by: "Ada",
        document: { doc: "file", path: "icon.png" },
        op: { op: "put-file", content: { blob: { transferId: "t1", digest: DIGEST, size: 3 } } },
        basedOn: 0,
      });
      await first.bytesArrived(PROJECT, "t1");
      expect(kept.get("t1")).toEqual(Buffer.from([0, 2, 3]));

      // A restart empties the blob store; the kept copy is what the version is written from.
      const clock = { now: 0 };
      const second = authorities(db, repository, [], clock, { blobs: new Map(), keeper });
      await second.snapshot(PROJECT);
      expect(repository.blobs.at(-1)).toEqual([{ path: "icon.png", bytes: Buffer.from([0, 2, 3]), replace: true }]);
      // Still kept beside the version, until that version has had time to reach the disk.
      expect(kept.size).toBe(1);
      clock.now = 60_000;
      await second.tick();
      expect(kept.size).toBe(0);
      // And the version holds the bytes now, so a Studio starting from it gets them.
      expect((await second.base(PROJECT))?.files.get("icon.png")).toEqual(Buffer.from([0, 2, 3]));
    });
  });
});
