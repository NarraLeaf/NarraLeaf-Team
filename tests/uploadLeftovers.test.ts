/**
 * What an upload that never finished leaves behind, and how many may be arriving at once.
 *
 * A package is streamed to disk before it is read, up to eight gibibytes of it, and removed when
 * its request ends. A request that never ends as far as this process is concerned (the process was
 * killed, the machine lost power) leaves the file, and nothing else ever looked for it.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { sweepUploadLeftovers } from "../src/web/leftovers.js";
import { Turns } from "../src/web/turns.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-leftovers-");

describe("what a start clears away", () => {
  it("takes the packages and stages nobody is importing, and the halves of uploads, and nothing that finished", async () => {
    const root = await temporaryRoot();
    await mkdir(join(root, "imports", "stage-abc", "assets"), { recursive: true });
    await writeFile(join(root, "imports", "4b0c.nlspkg"), "half a package");
    await writeFile(join(root, "imports", "stage-abc", "assets", "a.png"), "x");
    await mkdir(join(root, "builds", "p1"), { recursive: true });
    await mkdir(join(root, "attachments", "p1"), { recursive: true });
    await writeFile(join(root, "builds", "p1", "b-1.part"), "half a build");
    await writeFile(join(root, "builds", "p1", "b-2"), "a whole build");
    await writeFile(join(root, "attachments", "p1", "a-1.part"), "half a picture");
    await writeFile(join(root, "attachments", "p1", "a-2"), "a whole picture");

    const said: string[] = [];
    const removed = await sweepUploadLeftovers(root, (line) => said.push(line));

    expect(removed).toBe(4);
    expect(await readdir(join(root, "imports"))).toEqual([]);
    expect(await readdir(join(root, "builds", "p1"))).toEqual(["b-2"]);
    expect(await readdir(join(root, "attachments", "p1"))).toEqual(["a-2"]);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/4/);
  });

  it("is nothing on a server that has never taken an upload", async () => {
    const said: string[] = [];
    expect(await sweepUploadLeftovers(await temporaryRoot(), (line) => said.push(line))).toBe(0);
    expect(said).toEqual([]);
  });
});

describe("how many may be arriving at once", () => {
  it("is so many for an account and so many for the server, and a turn given back can be taken again", () => {
    const turns = new Turns(3, 2);
    const first = turns.take("ada");
    expect(first).toBeDefined();
    expect(turns.take("ada")).toBeDefined();
    // A third from the same account, while its two are still arriving.
    expect(turns.take("ada")).toBeUndefined();
    expect(turns.take("bob")).toBeDefined();
    // The server's own count.
    expect(turns.take("eve")).toBeUndefined();

    first?.();
    // Given back twice is given back once.
    first?.();
    expect(turns.take("eve")).toBeDefined();
    expect(turns.take("bob")).toBeUndefined();
  });
});
