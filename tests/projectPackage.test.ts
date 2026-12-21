// Reading a Studio project package (src/projects/package.ts): the file an empty
// team project takes its first version from.
//
// One package here was written with Studio's own MessagePack encoder in Studio's
// own layout, so the reader is checked against the writer it has to agree with
// and not only against the fixture encoder beside these tests.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { decodeMsgpack, MsgpackBudgetError } from "../src/projects/msgpack.js";
import { isLeftOut, PACKAGE_FILE_LIMIT, packagePath, ProjectPackageError, readProjectPackage } from "../src/projects/package.js";
import { encodeMsgpack } from "./msgpack-fixture.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-package-");

/**
 * Four files - a project file, a story index, an empty asset and a session lock - laid out as
 * Studio's `writeProjectPackage` writes them, the index encoded by `msgpack-lite`.
 */
const STUDIO_PACKAGE_BASE64 =
  "TkxTUEtHAAJwcm9qZWN0LWZpbGV7InN0b3JpZXMiOltdfXiHpmZvcm1hdNkgbmFycmFsZWFmLXN0dWRpby5wcm9qZWN0LXBhY2th" +
  "Z2WndmVyc2lvbgKpY3JlYXRlZEF0uDIwMjYtMTEtMjVUMDA6MDA6MDAuMDAwWqtwcm9qZWN0TmFtZaREZW1vsXByb2plY3RJZGVu" +
  "dGlmaWVysGNvbS5leGFtcGxlLmRlbW+rZGlyZWN0b3JpZXOSpmVkaXRvcqxlZGl0b3Ivc3RvcnmlZmlsZXOUgqRwYXRoq2dhbWUu" +
  "bmxwcm9qpHNpemUMgqRwYXRot2VkaXRvci9zdG9yeS9pbmRleC5qc29upHNpemUOgqRwYXRot2VkaXRvci9hc3NldHMvZW1wdHku" +
  "dHh0pHNpemUAgqRwYXRoti5ubHN0dWRpby9zZXNzaW9uLmxvY2ukc2l6ZQE1AQAA";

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

async function onDisk(bytes: Buffer): Promise<string> {
  const path = join(await temporaryRoot(), "upload.nlspkg");
  await writeFile(path, bytes);
  return path;
}

describe("reading a project package", () => {
  it("reads a package Studio wrote, and says where each file's bytes are", async () => {
    const bytes = Buffer.from(STUDIO_PACKAGE_BASE64, "base64");
    const read = await readProjectPackage(await onDisk(bytes));

    expect(read.projectName).toBe("Demo");
    expect(read.projectIdentifier).toBe("com.example.demo");
    expect(read.files.map((file) => file.path)).toEqual(["game.nlproj", "editor/story/index.json", "editor/assets/empty.txt"]);
    // Studio's session lock is the one machine's, never the project's.
    expect(read.leftOut).toBe(1);
    const story = read.files[1]!;
    expect(bytes.subarray(story.offset, story.offset + story.size).toString("utf8")).toBe('{"stories":[]}');
    expect(read.files[2]).toMatchObject({ size: 0 });
  });

  it("refuses a file that is not a package", async () => {
    await expect(readProjectPackage(await onDisk(Buffer.from("PK\u0003\u0004 not a package at all")))).rejects.toThrow(ProjectPackageError);
  });

  it("refuses an old-format package with the remedy rather than reading it", async () => {
    const legacy = Buffer.concat([Buffer.from([0x4e, 0x4c, 0x53, 0x50, 0x4b, 0x47, 0x00, 1]), encodeMsgpack({ files: [] }), Buffer.alloc(4)]);
    await expect(readProjectPackage(await onDisk(legacy))).rejects.toThrow("export the project again");
  });

  it("refuses a package whose sizes do not add up to what it carries", async () => {
    const whole = pack([["game.nlproj", Buffer.from("p")], ["a.json", Buffer.from("{}")]]);
    const lying = pack([["game.nlproj", Buffer.from("p")], ["a.json", Buffer.from("{}")]], {
      files: [{ path: "game.nlproj", size: 1 }, { path: "a.json", size: 5 }],
    });
    await expect(readProjectPackage(await onDisk(whole))).resolves.toBeDefined();
    await expect(readProjectPackage(await onDisk(lying))).rejects.toThrow("damaged or incomplete");
  });

  it("refuses a package that holds no project file at its top", async () => {
    await expect(readProjectPackage(await onDisk(pack([["editor/game.nlproj", Buffer.from("p")]])))).rejects.toThrow(".nlproj");
  });

  it("refuses a file named outside the project, or named twice", async () => {
    await expect(readProjectPackage(await onDisk(pack([["game.nlproj", Buffer.from("p")], ["../escape.txt", Buffer.from("x")]]))))
      .rejects.toThrow("outside the project");
    await expect(readProjectPackage(await onDisk(pack([["game.nlproj", Buffer.from("p")], ["A.txt", Buffer.from("x")], ["a.txt", Buffer.from("y")]]))))
      .rejects.toThrow("twice");
  });

  it("never takes a repository, Studio's own folder or build output from a package", async () => {
    const read = await readProjectPackage(await onDisk(pack([
      ["game.nlproj", Buffer.from("p")],
      [".lore/config.toml", Buffer.from("x")],
      [".nlstudio/services/panels.json", Buffer.from("x")],
      ["dist/game.exe", Buffer.from("x")],
      ["scripts/node_modules/x/index.js", Buffer.from("x")],
      [".loreignore", Buffer.from("x")],
    ])));
    // `.loreignore` is a policy file about this project, and it travels.
    expect(read.files.map((file) => file.path)).toEqual(["game.nlproj", ".loreignore"]);
    expect(read.leftOut).toBe(4);
  });
});

describe("a package path that is one name where it was written and another where it lands", () => {
  // The rule itself is src/projects/safePath.ts and is tested beside it. These
  // are about a package holding to it: which spellings are left out with the
  // folder they name, and which refuse the package.
  const project: [string, Buffer] = ["game.nlproj", Buffer.from("p")];

  it("leaves an excluded folder out however its name is cased", async () => {
    const read = await readProjectPackage(await onDisk(pack([
      project,
      [".LORE/config.toml", Buffer.from("x")],
      [".NlStudio/services/panels.json", Buffer.from("x")],
      ["DIST/game.exe", Buffer.from("x")],
      ["scripts/Node_Modules/x/index.js", Buffer.from("x")],
      ["Editor/Cache/x.bin", Buffer.from("x")],
      ["art/THUMBS.DB", Buffer.from("x")],
    ])));

    expect(read.files.map((file) => file.path)).toEqual(["game.nlproj"]);
    expect(read.leftOut).toBe(6);
  });

  it("refuses the spellings Windows resolves to an excluded folder", async () => {
    // Each of these passed a rule that compared names as text and was then
    // written inside `.lore` or `.nlstudio`: the first two were measured on an
    // NTFS volume, and the last two are dropped by any program that hands
    // Windows the path as it stands.
    for (const path of [
      "LORE~1/config.toml",
      ".lore::$INDEX_ALLOCATION/config.toml",
      "NLSTUD~1/services/panels.json",
      ".lore./config.toml",
      ".lore /config.toml",
    ]) {
      await expect(readProjectPackage(await onDisk(pack([project, [path, Buffer.from("x")]]))), path)
        .rejects.toThrow("names a file this server does not take");
    }
  });

  it("refuses a second stream, a device and a control character, and says which name", async () => {
    await expect(readProjectPackage(await onDisk(pack([project, ["editor/notes.txt:hidden", Buffer.from("x")]]))))
      .rejects.toThrow("the name notes.txt:hidden has a colon in it");
    await expect(readProjectPackage(await onDisk(pack([project, ["assets/nul.txt", Buffer.from("x")]]))))
      .rejects.toThrow("the name nul.txt is the name of a device on Windows");
    await expect(readProjectPackage(await onDisk(pack([project, ["a\nb.txt", Buffer.from("x")]]))))
      .rejects.toThrow("the name a\\u000ab.txt has a control character in it");
  });

  it("refuses two entries that are one file on a host that folds names", async () => {
    // The same letter written as one code point and as a letter and a
    // combining accent: one file on a Mac, and the second write would win.
    await expect(readProjectPackage(await onDisk(pack([project, ["art/caf\u00e9.png", Buffer.from("x")], ["art/cafe\u0301.png", Buffer.from("y")]]))))
      .rejects.toThrow("twice");
  });

  it("compares a left-out name folded, whoever asks", () => {
    // `isLeftOut` is exported, and a caller need not have refused these first.
    expect(isLeftOut(".lore./x")).toBe(true);
    expect(isLeftOut(".GIT /config")).toBe(true);
    expect(isLeftOut("scripts/.NarraLeaf./x")).toBe(true);
    expect(isLeftOut("art/.DS_Store")).toBe(true);
    expect(isLeftOut("Old.NLSPKG")).toBe(true);
    // And still not a name that merely starts the same way.
    expect(isLeftOut(".loreignore")).toBe(false);
    expect(isLeftOut("distribution/x")).toBe(false);
  });
});

describe("a package whose index is built to cost more than it weighs", () => {
  // Any account that may make a project may upload a package, and by default
  // that is every account. The index is the one part of a package this server
  // holds in memory, so it is the part that has to be bounded by something
  // other than its length: see INDEX_VALUE_BUDGET in src/projects/package.ts.

  /** A package with no files in it and these bytes for an index. */
  function withIndex(index: Buffer): Buffer {
    const trailer = Buffer.alloc(4);
    trailer.writeUInt32LE(index.length, 0);
    return Buffer.concat([MAGIC, index, trailer]);
  }

  /**
   * An index naming `count` empty files `f0000000.txt`, `f0000001.txt` and on, after the project
   * file, and as many directories. Written straight into one buffer: the fixture encoder makes a
   * buffer per value, and this is a million of them.
   */
  function indexOf(count: number): Buffer {
    const envelope = encodeMsgpack({
      format: "narraleaf-studio.project-package",
      version: 2,
      createdAt: "2026-11-25T00:00:00.000Z",
      projectName: "Demo",
      projectIdentifier: "com.example.demo",
    });
    // The envelope's map header says five fields; two lists follow, so it becomes seven.
    envelope.writeUInt8(0x87, 0);
    const list = (name: string, length: number): Buffer => {
      const header = Buffer.alloc(1 + name.length + 5);
      header.writeUInt8(0xa0 | name.length, 0);
      header.write(name, 1, "latin1");
      header.writeUInt8(0xdd, 1 + name.length);
      header.writeUInt32BE(length, 2 + name.length);
      return header;
    };
    const directory = (index: number): Buffer => encodeMsgpack(`d${String(index).padStart(7, "0")}`);
    const file = (path: string): Buffer => encodeMsgpack({ path, size: 0 });

    const directories = Buffer.concat(Array.from({ length: count }, (_, index) => directory(index)));
    const files = Buffer.concat([
      file("game.nlproj"),
      ...Array.from({ length: count - 1 }, (_, index) => file(`f${String(index).padStart(7, "0")}.txt`)),
    ]);
    return Buffer.concat([envelope, list("directories", count), directories, list("files", count), files]);
  }

  it("refuses an index of nothing but empty maps, before decoding it", async () => {
    // 4 MiB of upload that was 770 MiB of heap, and 25 MiB that was the end of
    // the process: running out of heap is not an error anything here catches.
    const count = 4 * 1024 * 1024;
    const bomb = Buffer.alloc(5 + count, 0x80);
    bomb.writeUInt8(0xdd, 0);
    bomb.writeUInt32BE(count, 1);
    const path = await onDisk(withIndex(bomb));

    const started = performance.now();
    const refusal = await readProjectPackage(path).catch((error: unknown) => error);
    const elapsed = performance.now() - started;

    expect(refusal).toBeInstanceOf(ProjectPackageError);
    expect((refusal as Error).message).toContain("more files than this server takes");
    // Reading four mebibytes back off the disk is inside this figure, which is
    // why it is not smaller. Undefended the decode alone was 580 ms.
    expect(elapsed).toBeLessThan(400);
  });

  it("counts what Studio writes the way the budget assumes", () => {
    // The arithmetic beside INDEX_VALUE_BUDGET, checked against an index Studio
    // encoded: fifteen values of envelope, five a file, one a directory. This
    // package has four files and two directories.
    const bytes = Buffer.from(STUDIO_PACKAGE_BASE64, "base64");
    const length = bytes.readUInt32LE(bytes.length - 4);
    const index = bytes.subarray(bytes.length - 4 - length, bytes.length - 4);
    const values = 15 + 4 * 5 + 2;

    expect(() => decodeMsgpack(index, values)).not.toThrow();
    expect(() => decodeMsgpack(index, values - 1)).toThrow(MsgpackBudgetError);
  });

  // These two build and read an index of two hundred thousand files, which is a second and a
  // half on a machine with nothing else to do and several times that beside the rest of the
  // suite. The time allowed is for that, and is not a figure either is held to.
  it("takes a package of as many files as a package may hold, and as many directories", async () => {
    const read = await readProjectPackage(await onDisk(withIndex(indexOf(PACKAGE_FILE_LIMIT))));

    expect(read.files).toHaveLength(PACKAGE_FILE_LIMIT);
  }, 60_000);

  it("refuses one file more than that, and says it is the number of files", async () => {
    await expect(readProjectPackage(await onDisk(withIndex(indexOf(PACKAGE_FILE_LIMIT + 1)))))
      .rejects.toThrow(`more files than this server takes (the most is ${PACKAGE_FILE_LIMIT.toLocaleString("en-US")})`);
  }, 60_000);
});

describe("package paths", () => {
  it("are relative, forward-slashed and never climb", () => {
    expect(packagePath("editor\\story\\index.json")).toBe("editor/story/index.json");
    for (const bad of ["/etc/passwd", "C:/x", "a/../b", "a//b", "./a", ""]) {
      expect(() => packagePath(bad)).toThrow(ProjectPackageError);
    }
  });

  it("leave out what Studio leaves out of an export", () => {
    expect(isLeftOut("editor/cache/x.bin")).toBe(true);
    expect(isLeftOut("editor/assets/remote/x.png")).toBe(true);
    expect(isLeftOut("editor/assets/local/x.png")).toBe(false);
  });
});
