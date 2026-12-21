// Which names a project may hold (src/projects/safePath.ts).
//
// A path arrives from another machine and is written on this one, and the two
// do not have to agree about what a name is. Every case below is a spelling
// that is one name to the host that sent it and a different thing to the host
// that writes it, and each was checked against a real NTFS volume: `LORE~1/x`
// and `.lore::$INDEX_ALLOCATION/x` both landed inside `.lore`, and `a:b` made a
// file called `a`.
import { describe, expect, it } from "vitest";

import { checkProjectPath, foldName, unsafeNameReason } from "../src/projects/safePath.js";

describe("comparing a name the way a host that folds names does", () => {
  it("folds case", () => {
    expect(foldName(".LORE")).toBe(".lore");
    expect(foldName("Node_Modules")).toBe("node_modules");
    expect(foldName("Thumbs.DB")).toBe("thumbs.db");
  });

  it("folds the letters only some hosts fold, so that the strictest of them is matched", () => {
    // U+017F, the long s, upper-cases to S, and a volume that compares names
    // by case folding holds `.nl\u017Ftudio` and `.nlstudio` as one entry.
    expect(foldName(".nl\u017Ftudio")).toBe(".nlstudio");
    // U+212A, the Kelvin sign, lower-cases to k.
    expect(foldName("\u212Aeys")).toBe("keys");
  });

  it("drops the dots and spaces a name ends in, which Windows drops too", () => {
    expect(foldName(".lore.")).toBe(".lore");
    expect(foldName(".lore ")).toBe(".lore");
    expect(foldName(".lore. . ")).toBe(".lore");
    // Only at the end: these are other names.
    expect(foldName(" .lore")).toBe(" .lore");
    expect(foldName(".lo.re")).toBe(".lo.re");
  });

  it("holds one name for the two ways of writing an accented letter", () => {
    // One code point, and a letter with a combining accent after it. They are
    // one file on a Mac and two entries in an index.
    expect(foldName("caf\u00e9.png")).toBe(foldName("cafe\u0301.png"));
  });
});

describe("a name no project holds on every host", () => {
  it("takes the names projects are made of", () => {
    for (const name of [
      "game.nlproj",
      "index.json",
      ".loreignore",
      "smile (final) v2.png",
      "\u7acb\u3061\u7d75.png",
      "~draft.txt",
      "notes~.txt",
      "a~b.txt",
      "console.log",
      "auxiliary.json",
      "com10.txt",
      "nul-terminated.bin",
    ]) {
      expect(unsafeNameReason(name), name).toBeUndefined();
    }
  });

  it("refuses a colon, which names a second stream of another file", () => {
    for (const name of ["a:b", ".lore::$INDEX_ALLOCATION", "C:", "x:"]) {
      expect(unsafeNameReason(name), name).toContain("colon");
    }
  });

  it("refuses a control character", () => {
    for (const name of ["a\u0000b", "a\nb", "a\u001bb", "a\u007fb", "a\u0085b"]) {
      expect(unsafeNameReason(name), JSON.stringify(name)).toContain("control character");
    }
  });

  it("refuses a backslash, which is a second separator on Windows", () => {
    expect(unsafeNameReason("a\\b")).toContain("backslash");
  });

  it("refuses a name that ends in a dot or a space", () => {
    for (const name of [".lore.", ".lore ", "a. ", "a ."]) {
      expect(unsafeNameReason(name), JSON.stringify(name)).toContain("ends in");
    }
  });

  it("refuses the shape of a Windows short name", () => {
    for (const name of ["LORE~1", "lore~1", "NLSTUD~1", "GIT~2", "PROGRA~1.TXT", "take~2.ogg"]) {
      expect(unsafeNameReason(name), name).toContain("short name");
    }
  });

  it("refuses a Windows device, with an extension or without", () => {
    for (const name of [
      "CON", "con", "PRN", "AUX", "NUL", "nul.txt", "NUL.tar.gz", "Aux.json",
      "COM1", "com9.log", "LPT1", "lpt9", "COM0", "LPT0", "COM\u00b9", "CONIN$", "conout$",
      // The base name is compared with the spaces it ends in dropped, as the host drops them.
      "nul .txt",
    ]) {
      expect(unsafeNameReason(name), name).toContain("device");
    }
  });
});

describe("a path inside a project", () => {
  it("is its names, in order", () => {
    expect(checkProjectPath("editor/story/index.json")).toEqual({ ok: true, names: ["editor", "story", "index.json"] });
    expect(checkProjectPath("game.nlproj")).toEqual({ ok: true, names: ["game.nlproj"] });
  });

  it("is refused as outside the project when it is empty, absolute or climbs", () => {
    for (const path of ["", " ", "/etc/passwd", "a/../b", "..", "a//b", "./a", "a/", "a/./b"]) {
      expect(checkProjectPath(path), JSON.stringify(path)).toMatchObject({ ok: false, kind: "outside" });
    }
  });

  it("is refused for a name in it, with which name and why", () => {
    const refused = checkProjectPath("editor/LORE~1/config.toml");

    expect(refused).toMatchObject({ ok: false, kind: "name" });
    expect(refused.ok ? "" : refused.reason).toContain("LORE~1");
    expect(refused.ok ? "" : refused.reason).toContain("short name");

    for (const path of ["C:/x", "a/b:c", "a\\b", ".lore./x", "assets/nul.txt", "a/b\u0000c"]) {
      expect(checkProjectPath(path), JSON.stringify(path)).toMatchObject({ ok: false, kind: "name" });
    }
  });

  it("does not put a control character from a name into its own sentence", () => {
    // The sentence is shown to whoever uploaded and may be written to a log.
    const refused = checkProjectPath("a\u001b[2Jb/x");

    expect(refused.ok ? "" : refused.reason).not.toContain("\u001b");
    expect(refused.ok ? "" : refused.reason).toContain("\\u001b");
  });
});
