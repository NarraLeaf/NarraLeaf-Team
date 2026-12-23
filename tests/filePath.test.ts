import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  fileAliasFault,
  fileCollisionFault,
  fileNameFault,
  reachesRepositoryState,
} from "../src/authority/filePath.js";
import { isTeamFilePath, projectAreaOf } from "../studio-kernel/vendor/kernel.js";

/** Paths an honest Studio sends: every one of them has to stay a path a file may be put at. */
const HONEST = [
  "editor/save-schema.json",
  "editor/transform-presets.json",
  "editor/services/character.json",
  "editor/localization/zh-CN.json",
  "editor/localization/keys.json",
  "editor/voice/ja.json",
  "editor/ui/uidoc.json",
  "assets/assets.metadata.image.json",
  "assets/content/ab/12/cd34000040008000000000000001",
  "assets/content/cd/34/ef56000040008000000000000002/textures/Skin Diffuse.PNG",
  "scripts/Main.ts",
  "scripts/console.log.ts",
  "README.md",
  "icon.png",
  "docs/第一章 草稿.txt",
  "notes/com10.txt",
  ".editorconfig",
  "a.b.c/d-e_f (2).txt",
];

describe("the name of a file this server will hold", () => {
  it("is any name an editor gives a file", () => {
    for (const path of HONEST) {
      expect({ path, fault: fileNameFault(path) ?? fileAliasFault(path) }).toEqual({ path, fault: undefined });
    }
  });

  it("is not a name the repository or a machine keeps for itself, in any case or with a trailing dot or space", () => {
    for (const path of [
      ".git/config",
      ".GIT/config",
      "a/.Git/hooks/pre-commit",
      ".lore/objects/x",
      ".LORE/x",
      ".Lore./x",
      ".nlstudio/layout.json",
      ".NLStudio /layout.json",
      "scripts/NODE_MODULES/x/index.js",
      "a/.ds_store",
      "a/THUMBS.DB",
    ]) {
      expect({ path, fault: fileNameFault(path) !== undefined }).toEqual({ path, fault: true });
    }
  });

  it("is not a device's name, with or without an extension", () => {
    for (const path of ["NUL", "nul.txt", "a/CON", "a/con.tar.gz", "prn/x.txt", "Aux.json", "COM1", "com9.log", "LPT1.txt", "a/lpt5/b", "nul .txt"]) {
      expect({ path, fault: fileNameFault(path) !== undefined }).toEqual({ path, fault: true });
    }
  });

  it("holds no colon or control character, ends in no dot or space, and has no empty part", () => {
    for (const path of [
      "a:b.txt",
      "notes.txt:hidden",
      "C:/x.txt",
      "a/b\u0000c",
      "a/b\nc.txt",
      "a/\u007f.txt",
      "notes.",
      "notes.txt ",
      "a./b.txt",
      "a /b.txt",
      "a//b.txt",
      "/a.txt",
      "a/./b.txt",
      "a/../b.txt",
      "a\\b.txt",
      "",
    ]) {
      expect({ path, fault: fileNameFault(path) !== undefined }).toEqual({ path, fault: true });
    }
  });

  it("does not quote what was sent in what it answers", () => {
    const fault = fileNameFault("planted<script>/NUL");
    expect(fault).toBeDefined();
    expect(fault).not.toContain("planted");
  });

  it("knows every name the kernel leaves out of a project", () => {
    // The kernel does not export its list, so it is read out of the bundle: a
    // name added there and not here would be a name this server holds a file
    // under in another case.
    const bundle = readFileSync(fileURLToPath(new URL("../studio-kernel/vendor/kernel.js", import.meta.url)), "utf8");
    const declared = /var EXCLUDED_NAMES = \/\* @__PURE__ \*\/ new Set\(\[([\s\S]*?)\]\);/.exec(bundle)?.[1];
    expect(declared).toBeDefined();
    const names = [...(declared ?? "").matchAll(/^\s*"([^"]+)",?\s*$/gm)].map((match) => match[1]!);
    expect(names.length).toBeGreaterThanOrEqual(6);
    for (const name of names) {
      expect(isTeamFilePath(`a/${name}/b.txt`)).toBe(false);
      expect({ name, fault: fileNameFault(`a/${name.toUpperCase()}/b.txt`) !== undefined }).toEqual({ name, fault: true });
      expect({ name, fault: fileNameFault(`a/${name.toLowerCase()}. /b.txt`) !== undefined }).toEqual({ name, fault: true });
    }
  });
});

describe("a path that is another path on a file system that ignores case", () => {
  it("is not one the kernel keeps: a document, the story library, what a project does not share", () => {
    for (const path of [
      // A document, which is put as text and parsed; under another case it was a file nobody parsed.
      "Editor/ui/uidoc.json",
      "editor/UI/uidoc.json",
      "editor/services/Character.json",
      "EDITOR/variables.json",
      // The stories, their library and their comments are not files a project shares at all.
      "editor/story/Index.json",
      "editor/Story/stories/abc/storydoc.json",
      "editor/Story-Comments.json",
      // Nor is build output, a cache, or the ignore file.
      "Dist/game.exe",
      "editor/Cache/thumb.png",
      "scripts/.NarraLeaf/host.d.ts",
      ".LoreIgnore",
      "notes.NLTMP",
      // Nor is where an asset's bytes are kept, which is not a plain file's place.
      "Assets/content/ab/12/cd34",
    ]) {
      expect({ path, fault: fileAliasFault(path) !== undefined }).toEqual({ path, fault: true });
    }
    // A plain file under a capital is one the kernel shares, and from kernel 5 it is in the area a
    // disk that ignores case puts it in - so whoever is kept to some areas is held to that one.
    expect(fileAliasFault("Editor/story/notes.txt")).toBeUndefined();
    expect(projectAreaOf("Editor/story/notes.txt")).toBe("story");
  });
});

describe("a file or folder named for the prototype", () => {
  it("is refused wherever it stands in the path, and a name that only contains it is not", () => {
    for (const path of ["__proto__", "scripts/__proto__", "scripts/__proto__/polluted", "__proto__/scripts/intro.ts"]) {
      expect({ path, fault: fileNameFault(path) !== undefined }).toEqual({ path, fault: true });
    }
    for (const path of ["scripts/__proto__.ts", "scripts/my__proto__/intro.ts", "scripts/constructor.ts"]) {
      expect({ path, fault: fileNameFault(path) }).toEqual({ path, fault: undefined });
    }
  });
});

describe("another spelling of a file the project already has", () => {
  const held = ["scripts/intro.ts", "editor/save-schema.json", "scripts/caf\u00e9.ts"];

  it("is refused: a disk that ignores case keeps one file where the project would hold two", () => {
    for (const path of ["Scripts/Intro.ts", "scripts/INTRO.ts", "scripts/intro.TS", "Editor/Save-Schema.json", "scripts/cafe\u0301.ts"]) {
      expect({ path, fault: fileCollisionFault(path, held) !== undefined }).toEqual({ path, fault: true });
    }
  });

  it("says so without repeating the path", () => {
    expect(fileCollisionFault("Scripts/Intro.ts", held)).toMatch(/another spelling/);
    expect(fileCollisionFault("Scripts/Intro.ts", held)).not.toContain("Intro");
  });

  it("is not the file as the project spells it, nor a file with another name", () => {
    expect(fileCollisionFault("scripts/intro.ts", held)).toBeUndefined();
    expect(fileCollisionFault("scripts/intro2.ts", held)).toBeUndefined();
    expect(fileCollisionFault("scripts/Outro.ts", held)).toBeUndefined();
  });

  it("leaves a project that already holds both spellings able to write either", () => {
    // Made before this was asked. Refusing the write would leave nothing but deleting one of them.
    const both = ["scripts/intro.ts", "Scripts/Intro.ts"];
    expect(fileCollisionFault("scripts/intro.ts", both)).toBeUndefined();
    expect(fileCollisionFault("Scripts/Intro.ts", both)).toBeUndefined();
    expect(fileCollisionFault("SCRIPTS/INTRO.TS", both)).toBeDefined();
  });
});

describe("a file where a folder is, or under what is a file", () => {
  const held = ["editor/save-schema.json", "assets/assets.metadata.image.json", "assets/content/ab/12/cd34/textures/skin.png", "README"];

  it("is refused in either direction, whatever the case", () => {
    expect(fileCollisionFault("editor", held)).toBeDefined();
    expect(fileCollisionFault("Assets/Content", held)).toBeDefined();
    expect(fileCollisionFault("assets/content/ab/12/cd34", held)).toBeDefined();
    expect(fileCollisionFault("editor/save-schema.json/extra.txt", held)).toBeDefined();
    expect(fileCollisionFault("readme/first.md", held)).toBeDefined();
  });

  it("is not a file beside the others, or the same file again", () => {
    expect(fileCollisionFault("editor/save-schema.json", held)).toBeUndefined();
    expect(fileCollisionFault("editor/save-schema.json.bak", held)).toBeUndefined();
    expect(fileCollisionFault("editor/other.json", held)).toBeUndefined();
    expect(fileCollisionFault("READ", held)).toBeUndefined();
    expect(fileCollisionFault("assets/content/ab/12/cd35", held)).toBeUndefined();
  });
});

describe("what a repository keeps beside a project's files", () => {
  it("is found by where a path lands, not by how it is spelt", () => {
    for (const path of [".lore/x", ".LORE/x", ".git/config", ".Git./config", ".nlstudio /a", "./.lore/x", "a/../.lore/x", ".lore\\x", ".git", ".lore::$INDEX_ALLOCATION/x"]) {
      expect({ path, reaches: reachesRepositoryState(path) }).toEqual({ path, reaches: true });
    }
    for (const path of ["icon.png", "a/.lore/x", "assets/content/ab/12/cd34", ".loreignore", ".github/workflows/ci.yml"]) {
      expect({ path, reaches: reachesRepositoryState(path) }).toEqual({ path, reaches: false });
    }
  });
});
