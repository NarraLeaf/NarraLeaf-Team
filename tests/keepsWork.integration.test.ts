// What a real loreserver does to saved work when things stop at a bad moment.
//
// Skipped unless NLTEAM_TEST_LORESERVER_ROOT names a directory it may write to,
// as the other integration tests are.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openProjectAuthority, snapshotProject } from "../src/authority/project.js";
import { BACKUP_DIR, createBackup, restoreBackup } from "../src/backup.js";
import { dataRemoteUrl } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { commitStaged, flushRepository, releaseRepository, stagePaths } from "../src/lore/verbs.js";
import { waitForHealth } from "../src/loreserver/health.js";
import { ensureInstalled } from "../src/loreserver/install.js";
import { instanceLayout, LORESERVER_SETTLE_MS, writeInstance, type LoreserverPorts } from "../src/loreserver/layout.js";
import { resolveArtifact } from "../src/loreserver/pin.js";
import { Supervisor } from "../src/loreserver/supervisor.js";
import { authorityWorkingCopyPath } from "../src/projects/cache.js";
import { newProjectId } from "../src/projects/registry.js";
import { loreserverUrl, repositoryCreate } from "../src/projects/repository.js";
import { commitSnapshot, ensureWorkingCopy, readWorkingBytes, type WorkingCopyOptions } from "../src/projects/workingCopy.js";
import { storyDocumentPath, STORY_LIBRARY_PATH } from "../studio-kernel/vendor/kernel.js";

const configuredRoot = process.env["NLTEAM_TEST_LORESERVER_ROOT"] ?? "";
/** Away from the defaults and from the other integration tests' pairs. */
const PORTS = { dataPort: 41487, healthPort: 41489 };
/** Where the server restored from a backup listens, while the one it was taken of still runs. */
const RESTORED_PORTS = { dataPort: 41497, healthPort: 41499 };
const NOW = "2026-12-21T00:00:00.000Z";
const META = { createdAt: NOW, updatedAt: NOW };
const STORY = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const SCENE = "00000000-0000-4000-8000-000000000102";

function story(id: string, schemaVersion: number): string {
  return JSON.stringify({
    schemaVersion,
    id,
    name: "Story",
    entrySceneId: SCENE,
    chapters: [{ id: "c1", name: "Chapter 1", sceneIds: [SCENE], meta: META }],
    scenes: { [SCENE]: { id: SCENE, name: "Scene 1", runtimeName: "scene_1", description: "", rootBlockIds: [], blocks: {}, meta: META } },
    meta: META,
  }, null, 2);
}

function library(...ids: string[]): string {
  return JSON.stringify({
    schemaVersion: 2,
    stories: ids.map((id) => ({ id, name: "Story", documentPath: storyDocumentPath(id), ...META })),
    defaultStoryId: ids[0],
    meta: META,
  }, null, 2);
}

describe.skipIf(configuredRoot === "")("saved work and a real repository", () => {
  let root = "";
  let remote = "";
  let supervisor: Supervisor | undefined;

  async function serve(at: string, ports: LoreserverPorts): Promise<Supervisor> {
    const artifact = resolveArtifact();
    const layout = instanceLayout(at, artifact.binaryName);
    await ensureInstalled(layout, artifact);
    await writeInstance(layout, ports);
    const started = new Supervisor({
      name: "loreserver",
      command: layout.binaryPath,
      args: ["--config", layout.configDir],
      logPath: layout.logPath,
      settleMs: LORESERVER_SETTLE_MS,
    });
    await started.start();
    await waitForHealth(ports.healthPort, { timeoutMs: 60_000 });
    return started;
  }

  async function project(name: string): Promise<WorkingCopyOptions> {
    const id = newProjectId();
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        await repositoryCreate({ url: loreserverUrl(PORTS.dataPort), token: "unchecked", id, name });
        return { root, projectId: id, projectName: name, remote };
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }

  /** One file as the repository itself has it, from a copy nobody has used. */
  async function inRepository(options: WorkingCopyOptions, path: string): Promise<string | undefined> {
    const elsewhere = { ...options, root: await mkdtemp(join(configuredRoot, "peek-")) };
    const copy = await ensureWorkingCopy(elsewhere);
    const bytes = await readWorkingBytes(copy, path);
    await releaseRepository({ repositoryPath: copy.path, offline: true }).catch(() => undefined);
    return bytes?.toString("utf8");
  }

  beforeAll(async () => {
    await mkdir(configuredRoot, { recursive: true });
    root = await mkdtemp(join(configuredRoot, "keeps-"));
    remote = dataRemoteUrl("127.0.0.1", PORTS.dataPort);
    supervisor = await serve(root, PORTS);
  }, 120_000);
  afterAll(async () => {
    await supervisor?.stop();
  });

  it("saves version after version of several projects without ending the process", async () => {
    for (let one = 0; one < 5; one += 1) {
      const options = await project(`many-${one}`);
      for (let version = 0; version < 4; version += 1) {
        const files = new Map(Array.from({ length: 5 }, (_, at) => [`editor/presets/x${at}.json`, `${version}-${at}`]));
        expect((await commitSnapshot(options, files, "m")).revision).toBeDefined();
      }
    }
  }, 120_000);

  it("keeps a story a newer Studio saved, and leaves one nobody edited in the format it was in", async () => {
    const options = await project("formats");
    const newer = story(OTHER, 9_999);
    const older = story(STORY, 31);
    await commitSnapshot(options, new Map([
      [STORY_LIBRARY_PATH, library(STORY, OTHER)],
      [storyDocumentPath(STORY), older],
      [storyDocumentPath(OTHER), newer],
    ]), "First");

    const opened = await openProjectAuthority(options);
    expect(opened.unreadable.map((entry) => entry.path)).toEqual([storyDocumentPath(OTHER)]);
    opened.authority.submit({
      clientId: "a",
      by: "ada",
      document: { doc: "file", path: "editor/notes.json" },
      op: { op: "put-file", content: { encoding: "utf8", data: "{}" } },
    });
    const saved = await snapshotProject(options, opened.authority);
    expect(saved.changed).toEqual(["editor/notes.json"]);
    expect(await inRepository(options, storyDocumentPath(OTHER))).toBe(newer);
    expect(await inRepository(options, storyDocumentPath(STORY))).toBe(older);
  }, 120_000);

  it("does not take a commit that was never pushed for the project's latest version", async () => {
    const options = await project("unpushed");
    await commitSnapshot(options, new Map([["editor/presets/x.json", "one"]]), "First");
    const marker = `${authorityWorkingCopyPath(root, options.projectId)}.ready`;
    let marked: boolean | undefined;
    await commitSnapshot(options, new Map([["editor/presets/x.json", "two"]]), "Second", [{
      path: "assets/content/looks",
      // Read after the first file is written and before the commit.
      get bytes(): Buffer {
        marked = existsSync(marker);
        return Buffer.from("x");
      },
    }]);
    expect(marked).toBe(false);
    expect(existsSync(marker)).toBe(true);

    // So this is what a process that ends between the commit and the push leaves behind.
    const copy = await ensureWorkingCopy(options);
    // An empty marker is what a release before this one left there.
    await writeFile(marker, "");
    const globals = { repositoryPath: copy.path, offline: false, cache: true };
    await writeFile(join(copy.path, "editor", "presets", "x.json"), "three");
    await stagePaths(globals, [join(copy.path, "editor", "presets", "x.json")]);
    await commitStaged(globals, "never pushed");
    await flushRepository(globals);
    await releaseRepository(globals);

    expect((await readWorkingBytes(await ensureWorkingCopy(options), "editor/presets/x.json"))?.toString()).toBe("two");
  }, 120_000);

  it("saves a replaced asset's record and its bytes together, whatever stopped the save before", async () => {
    // An asset's file is named by its id, so its new bytes go where the old ones are, after the
    // record that names them is written. A save stopped between the two must leave the repository
    // with neither, and the next one must put both there: the new record over the old bytes is
    // what everybody who cloned the project would be given.
    const options = await project("replaced");
    const records = "assets/assets.metadata.image.json";
    const content = "assets/content/ab/12/cd34000040008000000000000001";
    const record = (hash: string): string => JSON.stringify({ "ab12cd34-0000-4000-8000-000000000001": { type: "image", name: "classroom", hash } });
    await commitSnapshot(options, new Map([[records, record("old")]]), "First", [{ path: content, bytes: Buffer.from("old bytes") }]);
    expect(await inRepository(options, content)).toBe("old bytes");

    // A save that ends where the bytes are written.
    await expect(commitSnapshot(options, new Map([[records, record("new")]]), "Second", [{
      path: content,
      get bytes(): Buffer {
        throw new Error("the disk gave out");
      },
    }])).rejects.toThrow("the disk gave out");
    expect(await inRepository(options, records)).toBe(record("old"));
    expect(await inRepository(options, content)).toBe("old bytes");

    // And a process that ends there, which tidies nothing: the record is in the working copy,
    // and the marker that called the copy whole has been taken away.
    const copy = await ensureWorkingCopy(options);
    await releaseRepository({ repositoryPath: copy.path, offline: true }).catch(() => undefined);
    await writeFile(join(copy.path, records), record("new"));
    await rm(`${authorityWorkingCopyPath(root, options.projectId)}.ready`);

    const saved = await commitSnapshot(options, new Map([[records, record("new")]]), "Second", [{ path: content, bytes: Buffer.from("new bytes") }]);
    expect(saved.revision).toBeDefined();
    expect([...saved.changed].sort()).toEqual([records, content].sort());
    expect(await inRepository(options, records)).toBe(record("new"));
    expect(await inRepository(options, content)).toBe("new bytes");

    // The same bytes again are no version.
    expect(await commitSnapshot(options, new Map([[records, record("new")]]), "Third", [{ path: content, bytes: Buffer.from("new bytes") }]))
      .toEqual({ changed: [] });
  }, 120_000);

  it("backs up while loreserver runs, into something a new server reads", async () => {
    const options = await project("backed-up");
    await commitSnapshot(options, new Map([["editor/presets/x.json", "kept"]]), "First");
    // Past the time loreserver may take to write it.
    await new Promise((resolve) => setTimeout(resolve, LORESERVER_SETTLE_MS));
    const database = await openMigratedDatabase(identityLayout(root).databasePath);
    let name: string;
    try {
      ({ name } = await createBackup(root, database));
    } finally {
      database.close();
    }

    const elsewhere = await mkdtemp(join(configuredRoot, "restored-"));
    expect(await restoreBackup(join(root, BACKUP_DIR, name), elsewhere, false)).toMatchObject({ kind: "restored" });
    const second = await serve(elsewhere, RESTORED_PORTS);
    try {
      const there = { ...options, root: elsewhere, remote: dataRemoteUrl("127.0.0.1", RESTORED_PORTS.dataPort) };
      expect(await inRepository(there, "editor/presets/x.json")).toBe("kept");
    } finally {
      await second.stop();
    }
  }, 120_000);

  it("has the newest version after being stopped right behind it", async () => {
    const options = await project("stopped");
    for (const text of ["one", "two", "three"]) {
      await commitSnapshot(options, new Map([["editor/presets/x.json", text]]), text);
    }
    await supervisor?.stop();
    supervisor = await serve(root, PORTS);
    expect(await inRepository(options, "editor/presets/x.json")).toBe("three");
  }, 120_000);
});
