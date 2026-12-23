// What the authority's working copy will not write through (src/projects/workingCopy.ts).
//
// A working copy is a checkout of a repository its editors push to, and the
// version-control library may check a link entry out as a real link. A path
// that is "inside the project" as text is then somewhere else on this server's
// disk once the operating system has followed it, and a snapshot written there
// is written as the server's user.
//
// Lore is not involved: its verbs are replaced below, so what runs is the
// working copy's own code against a directory these tests arrange. The links
// are real ones. A directory link is a junction on Windows, which needs no
// privilege; a link to a file needs one there, and the cases that want one are
// skipped, visibly, on a host that will not make it.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { authorityWorkingCopyPath } from "../src/projects/cache.js";
import { useTemporaryRoots } from "./temporary.js";

vi.mock("../src/lore/verbs.js", async (actual) => ({
  ...(await actual<typeof import("../src/lore/verbs.js")>()),
  cloneRepository: vi.fn(async () => undefined),
  commitStaged: vi.fn(async () => ({ revision: "r1" })),
  flushRepository: vi.fn(async () => undefined),
  loginWithToken: vi.fn(async () => undefined),
  pushBranch: vi.fn(async () => undefined),
  releaseRepository: vi.fn(async () => undefined),
  revisionHistory: vi.fn(async () => []),
  stagePaths: vi.fn(async () => undefined),
  syncRevision: vi.fn(async () => undefined),
}));

const { commitSnapshot, seedWorkingCopy } = await import("../src/projects/workingCopy.js");

const temporaryRoot = useTemporaryRoots("nlteam-working-copy-");
const PROJECT = "0123456789abcdef0123456789abcdef";

/** How this host links a directory without being asked for a privilege. */
const DIRECTORY_LINK = process.platform === "win32" ? "junction" : "dir";

/** Whether this host will make a link of `kind` for this process, found out by making one. */
function canLink(kind: "file" | typeof DIRECTORY_LINK): boolean {
  const scratch = mkdtempSync(join(tmpdir(), "nlteam-link-probe-"));
  try {
    const target = join(scratch, "target");
    if (kind === "file") {
      writeFileSync(target, "");
    } else {
      mkdirSync(target);
    }
    symlinkSync(target, join(scratch, "link"), kind);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const linksDirectories = canLink(DIRECTORY_LINK);
const linksFiles = canLink("file");

/**
 * A working copy as a finished clone leaves it, and somewhere outside it that nothing may reach:
 * a directory with one file in it, standing for the rest of this server's disk.
 */
async function arrange(): Promise<{ options: Parameters<typeof commitSnapshot>[0]; copy: string; outside: string }> {
  const root = await temporaryRoot();
  const outside = await temporaryRoot();
  await writeFile(join(outside, "kept.txt"), "the server's own");
  const copy = authorityWorkingCopyPath(root, PROJECT);
  await mkdir(join(copy, ".lore"), { recursive: true });
  // What a finished clone leaves: an empty marker is a copy that was being written when the process stopped.
  await writeFile(`${copy}.ready`, "whole\n");
  return {
    options: { root, projectId: PROJECT, projectName: "harbour", remote: "lore://127.0.0.1:1" },
    copy,
    outside,
  };
}

describe("writing a snapshot into a working copy", () => {
  it("writes a file where the project says it goes, making the directories on the way", async () => {
    const { options, copy } = await arrange();

    const result = await commitSnapshot(options, new Map([["editor/story/index.json", '{"stories":[]}']]), "a version");

    expect(result).toEqual({ revision: "r1", changed: ["editor/story/index.json"] });
    expect(await readFile(join(copy, "editor/story/index.json"), "utf8")).toBe('{"stories":[]}');
  });

  it("writes a transfer's bytes over a different file already at their path", async () => {
    // An asset's file is named by the asset's id, so a replaced image arrives at the path the old
    // one is at. Left alone for being there, the version kept the old image under the new record.
    const { options, copy } = await arrange();
    const path = "assets/content/ab/cd/ef01";
    await mkdir(join(copy, "assets/content/ab/cd"), { recursive: true });
    await writeFile(join(copy, path), Buffer.from([0, 1, 1]));

    const result = await commitSnapshot(options, new Map(), "a version", [{ path, bytes: Buffer.from([0, 2, 2, 2]) }]);

    expect(result).toEqual({ revision: "r1", changed: [path] });
    expect(await readFile(join(copy, path))).toEqual(Buffer.from([0, 2, 2, 2]));
  });

  it("writes them over a file of the same length too", async () => {
    const { options, copy } = await arrange();
    const path = "assets/content/ab/cd/ef01";
    await mkdir(join(copy, "assets/content/ab/cd"), { recursive: true });
    await writeFile(join(copy, path), Buffer.from([0, 1, 1]));

    await commitSnapshot(options, new Map(), "a version", [{ path, bytes: Buffer.from([0, 2, 2]) }]);

    expect(await readFile(join(copy, path))).toEqual(Buffer.from([0, 2, 2]));
  });

  it("writes nothing, and makes no version, for bytes the file already holds", async () => {
    // The same transfer coming round again: after a restart, its edit is applied again.
    const { options, copy } = await arrange();
    const path = "assets/content/ab/cd/ef01";
    await mkdir(join(copy, "assets/content/ab/cd"), { recursive: true });
    await writeFile(join(copy, path), Buffer.from([0, 2, 2]));

    const result = await commitSnapshot(options, new Map(), "a version", [{ path, bytes: Buffer.from([0, 2, 2]) }]);

    expect(result).toEqual({ changed: [] });
  });

  it("leaves a folder alone that stands where a transfer's bytes would go", async () => {
    // An asset kept as a folder of files has that folder at the path a single file would have.
    const { options, copy } = await arrange();
    const path = "assets/content/ab/cd/ef01";
    await mkdir(join(copy, path), { recursive: true });
    await writeFile(join(copy, path, "model.json"), "{}");

    const result = await commitSnapshot(options, new Map(), "a version", [{ path, bytes: Buffer.from([0, 2, 2]) }]);

    expect(result).toEqual({ changed: [] });
    expect(await readFile(join(copy, path, "model.json"), "utf8")).toBe("{}");
  });

  it.skipIf(!linksDirectories)("refuses a document whose directory is a link out of the working copy", async () => {
    const { options, copy, outside } = await arrange();
    await symlink(outside, join(copy, "editor"), DIRECTORY_LINK);

    await expect(commitSnapshot(options, new Map([["editor/story/index.json", "{}"]]), "a version"))
      .rejects.toThrow(/editor in this project is a symbolic link.*editor\/story\/index\.json/);

    // Nothing arrived on the far side of the link, and throwing the working
    // copy away afterwards took the link and not what it pointed at.
    expect(await readdir(outside)).toEqual(["kept.txt"]);
    expect(await readFile(join(outside, "kept.txt"), "utf8")).toBe("the server's own");
  });

  it.skipIf(!linksDirectories)("refuses it however far down the link is", async () => {
    const { options, copy, outside } = await arrange();
    await mkdir(join(copy, "editor"), { recursive: true });
    await symlink(outside, join(copy, "editor", "story"), DIRECTORY_LINK);

    await expect(commitSnapshot(options, new Map([["editor/story/stories/one/storydoc.json", "{}"]]), "a version"))
      .rejects.toThrow(/editor\/story in this project is a symbolic link/);
    expect(await readdir(outside)).toEqual(["kept.txt"]);
  });

  it.skipIf(!linksDirectories)("refuses an asset's bytes the same way", async () => {
    const { options, copy, outside } = await arrange();
    await symlink(outside, join(copy, "assets"), DIRECTORY_LINK);

    await expect(commitSnapshot(options, new Map(), "a version", [{ path: "assets/content/ab/cd/ef01", bytes: Buffer.from("png") }]))
      .rejects.toThrow(/assets in this project is a symbolic link/);
    expect(await readdir(outside)).toEqual(["kept.txt"]);
  });

  it.skipIf(!linksFiles)("refuses a document that is itself a link to a file elsewhere", async () => {
    const { options, copy, outside } = await arrange();
    await symlink(join(outside, "kept.txt"), join(copy, "game.json"), "file");

    await expect(commitSnapshot(options, new Map([["game.json", "{}"]]), "a version"))
      .rejects.toThrow(/game\.json in this project is a symbolic link/);
    expect(await readFile(join(outside, "kept.txt"), "utf8")).toBe("the server's own");
  });

  it.skipIf(!linksFiles)("does not read through the link either, to see whether there is anything to write", async () => {
    // The file the link points at already holds exactly what the snapshot
    // would write. Deciding there was nothing to do would mean having read it,
    // and what a link points at is not this project's to read.
    const { options, copy, outside } = await arrange();
    await symlink(join(outside, "kept.txt"), join(copy, "game.json"), "file");

    await expect(commitSnapshot(options, new Map([["game.json", "the server's own"]]), "a version"))
      .rejects.toThrow(/symbolic link/);
  });
});

describe("putting a first version into a working copy", () => {
  it("hands the writer a place inside the working copy", async () => {
    const { options, copy } = await arrange();

    const result = await seedWorkingCopy(options, async (place) => {
      const target = place("editor/story/index.json");
      await mkdir(join(copy, "editor/story"), { recursive: true });
      await writeFile(target, "{}");
      return ["editor/story/index.json"];
    }, "a first version");

    expect(result).toEqual({ revision: "r1", changed: ["editor/story/index.json"] });
    expect(await readFile(join(copy, "editor/story/index.json"), "utf8")).toBe("{}");
  });

  it.skipIf(!linksDirectories)("does not hand out a place on the far side of a link", async () => {
    const { options, copy, outside } = await arrange();
    await symlink(outside, join(copy, "editor"), DIRECTORY_LINK);

    await expect(seedWorkingCopy(options, async (place) => {
      await writeFile(place("editor/index.json"), "{}");
      return ["editor/index.json"];
    }, "a first version")).rejects.toThrow(/editor in this project is a symbolic link/);
    expect(await readdir(outside)).toEqual(["kept.txt"]);
  });
});
