/**
 * Opening a project from its working copy keeps a picture's bytes as they are: a file that is not
 * text is held as base64, never decoded as UTF-8 on the way in.
 *
 * And it asks how big a file is before it reads one. The files are whatever a project's editors
 * pushed, an authority is loaded whenever somebody opens the project, and a document is parsed
 * whole: so a file's size was the size of what this server allocated, chosen by whoever pushed it.
 */
import { createHash } from "node:crypto";
import { mkdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { DOCUMENT_BYTES_LIMIT, HELD_FILE_LIMIT, loadProjectFiles } from "../src/authority/projectFiles.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-project-files-");
let checkedOut = "";
/** Every path asked of the working copy, so a test can say a file was never read. */
const readFromWorkingCopy: string[] = [];

vi.mock("../src/projects/workingCopy.js", async (actual) => {
  const real = await actual<typeof import("../src/projects/workingCopy.js")>();
  return {
    ...real,
    ensureWorkingCopy: async () => ({ path: checkedOut }),
    workingCopyHead: async () => undefined,
    readWorkingBytes: async (copy: Parameters<typeof real.readWorkingBytes>[0], path: string) => {
      readFromWorkingCopy.push(path);
      return real.readWorkingBytes(copy, path);
    },
  };
});

const { openProjectFiles } = await import("../src/authority/project.js");

const STORY = "editor/story/stories/71bb159f-1322-4539-b09f-9593a426a67d/storydoc.json";

describe("opening a project's files", () => {
  it("holds a picture as its bytes", async () => {
    checkedOut = await temporaryRoot();
    const path = "resources/characters/avatars/aoi/smile.png";
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
    await mkdir(join(checkedOut, "resources/characters/avatars/aoi"), { recursive: true });
    await writeFile(join(checkedOut, path), png);

    const loaded = await openProjectFiles({} as Parameters<typeof openProjectFiles>[0]);

    const held = loaded.files.get(path) as { encoding: string; data: string };
    expect(held.encoding).toBe("base64");
    expect(Buffer.from(held.data, "base64").equals(png)).toBe(true);
  });

  it("does not read a document larger than a document may be, and says so", async () => {
    // One byte past the limit and never written: the file is given its length and nothing else, so
    // this costs the disk a directory entry. Read and parsed, it was the size of the allocation.
    checkedOut = await temporaryRoot();
    readFromWorkingCopy.length = 0;
    await mkdir(join(checkedOut, "editor/story"), { recursive: true });
    await writeFile(join(checkedOut, "editor/story/index.json"), "");
    await truncate(join(checkedOut, "editor/story/index.json"), DOCUMENT_BYTES_LIMIT + 1);
    await mkdir(join(checkedOut, "editor/services"), { recursive: true });
    await writeFile(join(checkedOut, "editor/services/character.json"), "{}");
    const lines: string[] = [];

    const loaded = await openProjectFiles({} as Parameters<typeof openProjectFiles>[0], (line) => lines.push(line));

    expect(readFromWorkingCopy).not.toContain("editor/story/index.json");
    expect(loaded.files.has("editor/story/index.json")).toBe(false);
    // Reported where a document that does not parse is reported, with a sentence for a person.
    expect(loaded.unreadable).toHaveLength(1);
    expect(loaded.unreadable[0]?.path).toBe("editor/story/index.json");
    expect(loaded.unreadable[0]?.reason).toContain((DOCUMENT_BYTES_LIMIT + 1).toLocaleString("en-US"));
    expect(loaded.unreadable[0]?.reason).toContain(DOCUMENT_BYTES_LIMIT.toLocaleString("en-US"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("editor/story/index.json");
    // And the documents beside it are read as they were.
    expect(readFromWorkingCopy).toContain("editor/services/character.json");
    expect(loaded.files.has("editor/services/character.json")).toBe(true);
  });

  it("notes a whole file too large to hold without reading it into memory", async () => {
    // What it was before is what it still is, a note of its digest and its size: the last saved
    // version has the bytes. Only how the digest is reached has changed, a piece at a time.
    checkedOut = await temporaryRoot();
    readFromWorkingCopy.length = 0;
    const path = "resources/video/opening.bin";
    const bytes = Buffer.alloc(HELD_FILE_LIMIT + 1, 0x41);
    bytes.writeUInt32BE(0xdeadbeef, 1024);
    await mkdir(join(checkedOut, "resources/video"), { recursive: true });
    await writeFile(join(checkedOut, path), bytes);

    const loaded = await openProjectFiles({} as Parameters<typeof openProjectFiles>[0]);

    expect(readFromWorkingCopy).not.toContain(path);
    expect(loaded.files.get(path)).toEqual({
      $file: 1,
      stored: { digest: createHash("sha256").update(bytes).digest("hex"), size: HELD_FILE_LIMIT + 1 },
    });
    expect(loaded.unreadable).toEqual([]);
  });

  it("holds a whole file of exactly the most it holds", async () => {
    checkedOut = await temporaryRoot();
    const path = "resources/notes.txt";
    await mkdir(join(checkedOut, "resources"), { recursive: true });
    await writeFile(join(checkedOut, path), Buffer.alloc(HELD_FILE_LIMIT, 0x61));

    const loaded = await openProjectFiles({} as Parameters<typeof openProjectFiles>[0]);

    expect(loaded.files.get(path)).toMatchObject({ $file: 1, encoding: "utf8" });
  });
});

describe("loading a project from a list of files and their sizes", () => {
  /** A reader over named contents that remembers what it was asked for. */
  function source(contents: Record<string, string | Buffer>) {
    const asked: string[] = [];
    return {
      asked,
      read: async (path: string) => {
        asked.push(path);
        return contents[path];
      },
    };
  }

  it("goes by the size the listing gives, before anything is fetched", async () => {
    // A revision is read through its tree, which says how big each file is; fetching one is a
    // request to the version-control server, and the answer arrives whole.
    const { asked, read } = source({ [STORY]: "{}" });
    const lines: string[] = [];

    const loaded = await loadProjectFiles([{ path: STORY, size: DOCUMENT_BYTES_LIMIT + 1 }], read, { log: (line) => lines.push(line) });

    expect(asked).toEqual([]);
    expect(loaded.unreadable.map((entry) => entry.path)).toEqual([STORY]);
    expect(lines).toHaveLength(1);
  });

  it("reads a document of exactly the most a document may be", async () => {
    const { asked, read } = source({ "editor/services/character.json": "{}" });

    const loaded = await loadProjectFiles([{ path: "editor/services/character.json", size: DOCUMENT_BYTES_LIMIT }], read);

    expect(asked).toEqual(["editor/services/character.json"]);
    expect(loaded.unreadable).toEqual([]);
  });

  it("cannot be told a document is small and then handed a large one", async () => {
    // The listing and the read are two questions, and a file can change between them. What was
    // listed is a promise about what will be parsed, so more than a document may be is not parsed
    // however little was promised.
    const { read } = source({ "editor/services/character.json": Buffer.alloc(DOCUMENT_BYTES_LIMIT + 1, 0x20) });

    const loaded = await loadProjectFiles([{ path: "editor/services/character.json", size: 2 }], read);

    expect(loaded.files.size).toBe(0);
    expect(loaded.unreadable.map((entry) => entry.path)).toEqual(["editor/services/character.json"]);
  });

  it("hashes a large whole file through the source's stream when it has one", async () => {
    const { asked, read } = source({});
    const digest = vi.fn(async () => ({ digest: "ab".repeat(32), size: HELD_FILE_LIMIT + 1 }));

    const loaded = await loadProjectFiles([{ path: "resources/video/opening.bin", size: HELD_FILE_LIMIT + 1 }], read, { digest });

    expect(asked).toEqual([]);
    expect(digest).toHaveBeenCalledWith("resources/video/opening.bin");
    expect(loaded.files.get("resources/video/opening.bin")).toEqual({
      $file: 1,
      stored: { digest: "ab".repeat(32), size: HELD_FILE_LIMIT + 1 },
    });
  });

  it("ignores what is neither a document nor a file that travels whole, whatever its size", async () => {
    const { asked, read } = source({});

    const loaded = await loadProjectFiles([{ path: "assets/content/ab/cd/ef0123", size: 1024 * 1024 * 1024 }], read);

    expect(asked).toEqual([]);
    expect(loaded.files.size).toBe(0);
    expect(loaded.unreadable).toEqual([]);
  });
});
