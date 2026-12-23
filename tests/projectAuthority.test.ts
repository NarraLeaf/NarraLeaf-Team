import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import { idListFaultIn, OP_IDS_LIMIT } from "../src/authority/opShape.js";
import { ProjectAuthority, type ProjectEffect } from "../src/authority/projectAuthority.js";
import { applyProjectOp, type KernelProjectView } from "../studio-kernel/vendor/kernel.js";

const STORY = "00000000-0000-4000-8000-000000000001";
const SCENE = "00000000-0000-4000-8000-000000000102";
const NOW = "2026-11-14T00:00:00.000Z";
const STORY_PATH = `editor/story/stories/${STORY}/storydoc.json`;
const LIBRARY = "editor/story/index.json";
const CAST = "editor/services/character.json";
const DOC = { doc: "story", storyId: STORY };

function story(rows: Record<string, unknown> = {}): object {
  return {
    schemaVersion: 31,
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
        rootBlockIds: Object.keys(rows),
        blocks: rows,
        meta: { createdAt: NOW, updatedAt: NOW },
      },
    },
    meta: { createdAt: NOW, updatedAt: NOW },
  };
}

function library(): object {
  return {
    schemaVersion: 2,
    stories: [{ id: STORY, name: "Story", documentPath: STORY_PATH, createdAt: NOW, updatedAt: NOW }],
    meta: { createdAt: NOW, updatedAt: NOW },
  };
}

function narration(id: string, value: string) {
  return { id, kind: "nodeAction", parentId: null, childrenIds: [], payload: { action: "narration", text: { textId: `t-${id}`, role: "narration", value } } };
}

function project(): ProjectAuthority {
  return new ProjectAuthority({
    files: new Map<string, unknown>([[LIBRARY, library()], [STORY_PATH, story()]]),
    clock: () => NOW,
  });
}

const insert = (id: string, value = id) => ({ op: "insert-block", sceneId: SCENE, block: narration(id, value), target: { parentId: null } });
const update = (id: string, value: string) => ({ op: "update-block", sceneId: SCENE, blockId: id, payload: narration(id, value).payload });

type Scene = { rootBlockIds: string[]; blocks: Record<string, { payload: unknown }> };
const sceneOf = (server: ProjectAuthority): Scene => (server.file(STORY_PATH) as { scenes: Record<string, Scene> }).scenes[SCENE]!;

/** What `Object.prototype` holds before any test here has run. */
const PROTOTYPE_KEYS = Object.getOwnPropertyNames(Object.prototype);

/** Whatever a test managed to put on `Object.prototype`, taken off again so the next test starts clean. */
function added(): string[] {
  return Object.getOwnPropertyNames(Object.prototype).filter((key) => !PROTOTYPE_KEYS.includes(key));
}

afterEach(() => {
  for (const key of added()) {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
});

describe("an edit that names the prototype", () => {
  // As they arrive: parsed from JSON, where `__proto__` is an ordinary key.
  const poisoned = [
    '{"op":"rename-scene","sceneId":"__proto__","name":"polluted"}',
    '{"op":"update-scene","sceneId":"x","fields":{"__proto__":{"polluted":true}}}',
    '{"op":"update-scene","sceneId":"x","fields":{"constructor":{"prototype":{"polluted":true}}}}',
    '{"op":"move-blocks","sceneId":"x","moves":[{"blockIds":["a","__proto__"],"target":{"parentId":null}}]}',
  ].map((text) => JSON.parse(text) as { op: string });

  it("is refused before the kernel is handed it, and leaves Object.prototype as it was", () => {
    // `rename-scene` on the scene called `__proto__` is what the kernel would
    // otherwise do to every object in the process: after it, `({}).name` was
    // whatever the edit said.
    const server = project();
    for (const [index, op] of poisoned.entries()) {
      const answer = server.submit({ clientId: `p${index}`, by: "mallory", document: DOC, op });
      expect(answer).toMatchObject({ kind: "refusal", reason: "rejected" });
    }
    expect(server.submit({ clientId: "d", by: "mallory", document: { doc: "story", storyId: "__proto__" }, op: insert("r1") }))
      .toMatchObject({ kind: "refusal", reason: "rejected" });
    expect(added()).toEqual([]);
    expect(({} as { name?: unknown }).name).toBeUndefined();
    expect(server.seq).toBe(0);
  });

  it("is skipped when it is read back out of the log, and the seq still moves past it", () => {
    // An effect stored before this was checked. Applying it again would do at
    // every start what it did the first time.
    const server = project();
    const applied = server.replay({ seq: 7, clientId: "old", by: "mallory", document: DOC, op: poisoned[0]!, at: NOW });
    expect(applied).toBe(false);
    expect(server.seq).toBe(7);
    expect(added()).toEqual([]);
    // And the edit after it applies as it would have.
    expect(server.replay({ seq: 8, clientId: "next", by: "alice", document: DOC, op: insert("r1"), at: NOW })).toBe(true);
    expect(sceneOf(server).rootBlockIds).toEqual(["r1"]);
  });

  it("leaves a line of text that merely mentions one alone", () => {
    const server = project();
    expect(server.submit({ clientId: "t", by: "alice", document: DOC, op: insert("r1", "the constructor of __proto__") }))
      .toMatchObject({ kind: "effect" });
  });
});

describe("the id lists of an edit", () => {
  const move = (...lists: string[][]) => ({
    op: "move-blocks",
    sceneId: SCENE,
    moves: lists.map((blockIds) => ({ blockIds, target: { parentId: null } })),
  });

  it("names an id once in a list, and no more ids than an edit of Studio's own could hold", () => {
    expect(idListFaultIn(move(["a", "b"], ["c"]))).toBeUndefined();
    expect(idListFaultIn(move(["a", "b", "a"]))).toEqual({ kind: "repeated" });
    // A list wherever it sits, under any key that holds ids.
    expect(idListFaultIn({ op: "x", deep: [{ scene: { rootBlockIds: ["a", "a"] } }] })).toEqual({ kind: "repeated" });
    expect(idListFaultIn({ op: "x", ids: ["a", "a"] })).toEqual({ kind: "repeated" });
    // The same row in two lists is two lists; a key that holds something else is not a list of ids.
    expect(idListFaultIn(move(["a"], ["a"]))).toBeUndefined();
    expect(idListFaultIn({ op: "x", words: ["a", "a"] })).toBeUndefined();

    const many = Array.from({ length: OP_IDS_LIMIT + 1 }, (_, index) => `b${index}`);
    expect(idListFaultIn(move(many.slice(0, OP_IDS_LIMIT)))).toBeUndefined();
    expect(idListFaultIn(move(many))).toEqual({ kind: "too-many", count: OP_IDS_LIMIT + 1 });
    // Counted across the whole edit, so many short lists are one long one.
    expect(idListFaultIn(move(...many.map((id) => [id])))).toEqual({ kind: "too-many", count: OP_IDS_LIMIT + 1 });
    // What an honest edit of the largest size can carry fits: UUIDs, as Studio mints them.
    expect(OP_IDS_LIMIT).toBeGreaterThanOrEqual(2000);
  });

  it("refuses a move that lists one row over and over, before the kernel walks anything", () => {
    // The kernel walks a row's whole subtree twice for every id listed, and the
    // walk is quadratic: one row with ten thousand children listed twelve
    // thousand times was an hour in which this server answered nobody.
    const server = project();
    server.submit({ clientId: "a", by: "alice", document: DOC, op: insert("r1") });
    const repeated = server.submit({ clientId: "m", by: "mallory", document: DOC, op: move(Array.from({ length: 12_000 }, () => "r1")) });
    expect(repeated).toMatchObject({ kind: "refusal", reason: "rejected" });
    expect(server.seq).toBe(1);
  });

  it("does not apply one again out of the log", () => {
    const server = project();
    server.replay({ seq: 1, clientId: "a", by: "alice", document: DOC, op: insert("r1"), at: NOW });
    expect(server.replay({ seq: 2, clientId: "m", by: "mallory", document: DOC, op: move(["r1", "r1"]), at: NOW })).toBe(false);
    expect(server.seq).toBe(2);
  });
});

describe("what the authority remembers having answered", () => {
  it("answers a resend to the account that sent it, and treats another account's same id as another edit", () => {
    // Keyed by the client id alone, an editor who could guess somebody's next
    // id sent an edit of their own under it first - and the other person's
    // edit was then answered with that one and never applied.
    const server = project();
    const theirs = server.submit({ clientId: "next", accountId: "mallory", by: "mallory", document: DOC, op: insert("m1") });
    const mine = server.submit({ clientId: "next", accountId: "alice", by: "alice", document: DOC, op: insert("a1") });

    expect(theirs).toMatchObject({ kind: "effect", seq: 1 });
    expect(mine).toMatchObject({ kind: "effect", seq: 2, by: "alice" });
    expect(sceneOf(server).rootBlockIds).toEqual(["m1", "a1"]);
    // Each one's own resend is still its own first answer.
    expect(server.submit({ clientId: "next", accountId: "alice", by: "alice", document: DOC, op: insert("a1") })).toBe(mine);
    expect(server.submit({ clientId: "next", accountId: "mallory", by: "mallory", document: DOC, op: insert("m1") })).toBe(theirs);
    expect(server.seq).toBe(2);
  });

  it("lets go of old answers, by how many and by how much they weigh", () => {
    // Every answer used to be kept for as long as the project stayed loaded, an
    // edit of ninety-six kilobytes included, so distinct large edits were heap.
    const server = project();
    const big = "x".repeat(90 * 1024);
    const first = { clientId: "big-0", accountId: "alice", by: "alice", document: DOC, op: insert("big-0", big) };
    const answer = server.submit(first);
    expect(server.submit(first)).toBe(answer);
    for (let index = 1; index <= 100; index += 1) {
      server.submit({ clientId: `big-${index}`, accountId: "alice", by: "alice", document: DOC, op: insert(`big-${index}`, big) });
    }
    // A hundred and one edits of ninety kilobytes are nine megabytes: the oldest
    // is no longer held, in the answers or in the log kept in memory.
    expect(server.remembered().answerBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(server.remembered().effectBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(server.submit(first)).not.toBe(answer);
    expect(server.since(0)).toBeUndefined();

    // And a great many small ones are bounded by their number.
    const small = project();
    const refused = { clientId: "r-0", accountId: "alice", by: "alice", document: DOC, op: { op: "teleport" } };
    const refusal = small.submit(refused);
    expect(small.submit(refused)).toBe(refusal);
    for (let index = 1; index <= 5000; index += 1) {
      small.submit({ clientId: `r-${index}`, accountId: "alice", by: "alice", document: DOC, op: { op: "teleport" } });
    }
    expect(small.remembered().answers).toBeLessThanOrEqual(1024);
    expect(small.submit(refused)).not.toBe(refusal);
  });
});

describe("the project authority", () => {
  it("applies intents in order, numbers them, and says which files they wrote", () => {
    const server = project();
    const first = server.submit({ clientId: "a1", by: "alice", document: DOC, op: insert("r1") });
    const second = server.submit({ clientId: "b1", by: "bob", document: DOC, op: { op: "rename-story", name: "Harbour" } });
    expect(first).toMatchObject({ kind: "effect", seq: 1, touched: [STORY_PATH] });
    expect(second).toMatchObject({ kind: "effect", seq: 2, touched: [STORY_PATH, LIBRARY] });
    expect(sceneOf(server).rootBlockIds).toEqual(["r1"]);
    expect((server.file(LIBRARY) as { stories: Array<{ name: string }> }).stories[0]!.name).toBe("Harbour");
  });

  it("gives a resent intent its first answer and applies it once", () => {
    const server = project();
    const intent = { clientId: "a1", by: "alice", document: DOC, op: insert("r1") };
    const first = server.submit(intent);
    expect(server.submit(intent)).toBe(first);
    expect(server.seq).toBe(1);
  });

  it("leaves nothing behind of an operation that does not apply", () => {
    const server = project();
    const before = server.serialize();
    const answer = server.submit({ clientId: "a1", by: "alice", document: DOC, op: { op: "delete-block", sceneId: "nope", blockId: "r" } });
    expect(answer).toMatchObject({ kind: "refusal", reason: "rejected" });
    expect(server.serialize()).toEqual(before);
    expect(server.seq).toBe(0);
  });

  it("refuses a verb the kernel does not know, and a record that is gone", () => {
    const server = project();
    expect(server.submit({ clientId: "x", by: "a", document: DOC, op: { op: "teleport" } })).toMatchObject({ reason: "rejected" });
    expect(server.submit({ clientId: "y", by: "a", document: DOC, op: { op: "rename-chapter", chapterId: "gone", name: "N" } }))
      .toMatchObject({ reason: "nothing-there" });
  });

  it("makes and removes whole stories", () => {
    const server = project();
    const other = "00000000-0000-4000-8000-000000000009";
    const otherPath = `editor/story/stories/${other}/storydoc.json`;
    const made = server.submit({
      clientId: "s1",
      by: "alice",
      document: { doc: "story", storyId: other },
      op: {
        op: "create-story",
        entry: { id: other, name: "Side", documentPath: otherPath, createdAt: NOW, updatedAt: NOW },
        document: { ...story(), id: other, name: "Side" },
      },
    });
    expect(made).toMatchObject({ kind: "effect", touched: [otherPath, LIBRARY] });
    expect(server.paths()).toContain(otherPath);
    server.submit({ clientId: "s2", by: "alice", document: { doc: "story", storyId: other }, op: { op: "delete-story" } });
    expect(server.paths()).not.toContain(otherPath);
    expect(server.serialize().has(otherPath)).toBe(false);
  });

  it("does not bring a file into being under a name no disk should be given, whatever the verb", () => {
    // A story is a file whose folder is the story's id, and the id is whatever
    // the edit says. One called CON, or ending in a dot, is a version that
    // cannot be written on Windows - and after it, no version can.
    const server = project();
    const create = (storyId: string) => server.submit({
      clientId: `s-${storyId}`,
      by: "mallory",
      document: { doc: "story", storyId },
      op: {
        op: "create-story",
        entry: { id: storyId, name: "Side", documentPath: `editor/story/stories/${storyId}/storydoc.json`, createdAt: NOW, updatedAt: NOW },
        document: { ...story(), id: storyId, name: "Side" },
      },
    });
    for (const storyId of ["CON", "nul.d", "a:b", "ends.", "ends ", ".git", "NODE_MODULES"]) {
      expect({ storyId, answer: create(storyId) }).toMatchObject({ storyId, answer: { kind: "refusal", reason: "rejected" } });
    }
    expect(server.seq).toBe(0);
    expect([...server.paths()].sort()).toEqual([LIBRARY, STORY_PATH].sort());
    // The library was not left saying there is such a story either.
    expect((server.file(LIBRARY) as { stories: unknown[] }).stories).toHaveLength(1);

    // An edit to a file the project already has is not judged by that file's name.
    const held = new ProjectAuthority({
      files: new Map<string, unknown>([[LIBRARY, library()], ["editor/story/stories/CON/storydoc.json", { ...(story() as object), id: "CON" }]]),
      clock: () => NOW,
    });
    expect(held.submit({ clientId: "e1", by: "alice", document: { doc: "story", storyId: "CON" }, op: insert("r1") })).toMatchObject({ kind: "effect" });
  });

  it("takes a project's first story when it has no story library yet", () => {
    // A project nobody has written a story in has no editor/story/index.json.
    const server = new ProjectAuthority({ files: new Map<string, unknown>(), clock: () => NOW });
    const first = "00000000-0000-4000-8000-000000000010";
    const firstPath = `editor/story/stories/${first}/storydoc.json`;
    const made = server.submit({
      clientId: "f1",
      by: "alice",
      document: { doc: "story", storyId: first },
      op: {
        op: "create-story",
        entry: { id: first, name: "Main", documentPath: firstPath, createdAt: NOW, updatedAt: NOW },
        document: { ...story(), id: first, name: "Main" },
      },
    });
    expect(made).toMatchObject({ kind: "effect", touched: [firstPath, LIBRARY] });
    expect(server.paths()).toEqual(expect.arrayContaining([firstPath, LIBRARY]));
    expect(JSON.parse(String(server.serialize().get(LIBRARY))).stories.map((entry: { id: string }) => entry.id)).toEqual([first]);
  });

  it("applies an operation that reaches another document: a deleted character's rows", () => {
    const row = { id: "r1", kind: "nodeAction", parentId: null, childrenIds: [], payload: { action: "dialogue", characterId: "alice", text: { textId: "t1", role: "dialogue", value: "hi" } } };
    const server = new ProjectAuthority({
      files: new Map<string, unknown>([
        [LIBRARY, library()],
        [STORY_PATH, story({ r1: row })],
        [CAST, { version: 1, characters: [{ profile: { id: "alice", name: "Alice" } }] }],
      ]),
      clock: () => NOW,
    });
    const answer = server.submit({ clientId: "c1", by: "bob", document: { doc: "characters" }, op: { op: "delete-character", characterId: "alice" } });
    expect(answer).toMatchObject({ kind: "effect", touched: [CAST, STORY_PATH] });
    expect((sceneOf(server).blocks.r1!.payload as { speakerName?: string }).speakerName).toBe("Alice");
  });

  it("lands an offline edit nobody else touched, and refuses one to a row changed since", () => {
    const server = project();
    server.submit({ clientId: "s1", by: "alice", document: DOC, op: insert("r1") });
    server.submit({ clientId: "s2", by: "alice", document: DOC, op: insert("r2") });
    const seen = server.seq;
    server.submit({ clientId: "a", by: "alice", document: DOC, op: update("r1", "alice's") });
    expect(server.submit({ clientId: "b2", by: "bob", basedOn: seen, document: DOC, op: update("r2", "bob's") })).toMatchObject({ kind: "effect" });
    expect(server.submit({ clientId: "b1", by: "bob", basedOn: seen, document: DOC, op: update("r1", "bob's") }))
      .toMatchObject({ kind: "refusal", reason: "conflict", conflicts: ["row:r1"] });
  });

  it("hands a Studio that missed something what it needs to arrive at the same files", () => {
    const server = project();
    const studio = new Map<string, unknown>([[LIBRARY, library()], [STORY_PATH, story()]]);
    const view: KernelProjectView = {
      get: (path) => studio.get(path),
      set: (path, value) => void studio.set(path, value),
      delete: (path) => void studio.delete(path),
    };
    server.submit({ clientId: "a1", by: "alice", document: DOC, op: insert("r1") });
    server.submit({ clientId: "a2", by: "alice", document: DOC, op: { op: "rename-story", name: "Renamed" } });
    for (const effect of server.since(0) as ProjectEffect[]) {
      applyProjectOp(view, effect.document, structuredClone(effect.op), { now: effect.at });
    }
    expect(studio.get(STORY_PATH)).toEqual(server.file(STORY_PATH));
    expect(studio.get(LIBRARY)).toEqual(server.file(LIBRARY));
  });

  it("persists before it counts, and a refused persist changes nothing", () => {
    const written: number[] = [];
    let fail = false;
    const server = new ProjectAuthority({
      files: new Map<string, unknown>([[LIBRARY, library()], [STORY_PATH, story()]]),
      persist: (effect) => {
        if (fail) throw new Error("disk full");
        written.push(effect.seq);
      },
    });
    server.submit({ clientId: "a", by: "x", document: DOC, op: insert("r1") });
    fail = true;
    expect(() => server.submit({ clientId: "b", by: "x", document: DOC, op: insert("r2") })).toThrow("disk full");
    expect(written).toEqual([1]);
    expect(server.seq).toBe(1);
    expect(sceneOf(server).rootBlockIds).toEqual(["r1"]);
  });

  it("runs a kernel bundled from Studio, with a stamp saying which", () => {
    const stamp = JSON.parse(readFileSync(new URL("../studio-kernel/vendor/stamp.json", import.meta.url), "utf8"));
    expect(typeof stamp.studioCommit).toBe("string");
    expect(ProjectAuthority.kernelVersion).toBe(5);
  });
});
