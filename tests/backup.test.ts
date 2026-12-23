import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vitest";

import { backupJob, createBackup, lastScheduledBackup, listBackups, restoreBackup } from "../src/backup.js";
import { run } from "../src/cli.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { Housekeeping } from "../src/identity/housekeeping.js";
import { BACKUP_EVERY_HOURS, BACKUP_KEEP, setPolicy } from "../src/identity/policy.js";
import { writeTarGzFile } from "../src/tar.js";
import { useTemporaryRoots } from "./temporary.js";

// Intercept individual filesystem operations while keeping the real archive and SQLite files.
const fault = vi.hoisted(() => vi.fn<(operation: string, path: string, to?: string) => void | Promise<void>>());
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async stat(path: string) {
      const info = await fs.stat(path);
      await fault("stat", path);
      return info;
    },
    async readdir(path: string) {
      await fault("readdir", path);
      return fs.readdir(path);
    },
    async rename(from: string, to: string) {
      await fault("rename", from, to);
      return fs.rename(from, to);
    },
  };
});

const temporaryRoot = useTemporaryRoots("nlteam-backup-");
let database: DatabaseSync | undefined;
afterEach(() => {
  fault.mockReset();
  database?.close();
  database = undefined;
});

async function server() {
  const root = await temporaryRoot();
  database = await openMigratedDatabase(join(root, "team.db"));
  await mkdir(join(root, "repos"));
  await writeFile(join(root, "repos", "HEAD"), "saved");
  return { root, db: database };
}

function failRead(operation: string, file: string, code: string) {
  fault.mockImplementation((op, path) => {
    if (op === operation && path === file) throw Object.assign(new Error(code), { code });
  });
}

describe("backup publication", () => {
  it.each([
    ["readdir", "repos", "EACCES"],
    ["readdir", "repos", "ENOENT"],
    ["stat", "HEAD", "ENOENT"],
    ["stat", "HEAD", "EIO"],
    ["stat", "upload.part", "EACCES"],
    ["stat", "write.lock", "EIO"],
  ] as const)("keeps the previous archive on %s %s %s", async (op, name, code) => {
    const { root, db } = await server();
    const old = await createBackup(root, db, 1_000);
    const archive = join(root, "backups", old.name);
    const bytes = await readFile(archive);
    const path = name === "repos" ? join(root, name) : join(root, "repos", name);
    if (op === "stat") await writeFile(path, "changed");
    failRead(op, path, code);
    await expect(createBackup(root, db, 1_000)).rejects.toThrow(path);
    expect(await readdir(join(root, "backups"))).toEqual([old.name]);
    expect(await readFile(archive)).toEqual(bytes);
  });

  it.each(["short", "missing"])("rejects a %s file after stat", async (kind) => {
    const { root, db } = await server();
    const file = join(root, "repos", "HEAD");
    fault.mockImplementation(async (op, path) => {
      if (op !== "stat" || path !== file) return;
      if (kind === "missing") await unlink(file);
      else await writeFile(file, "x");
    });
    await expect(createBackup(root, db)).rejects.toThrow(file);
    expect(await readdir(join(root, "backups"))).toEqual([]);
  });

  it("allows disappearing lock and part files and still copies ordinary files", async () => {
    const { root, db } = await server();
    for (const name of ["write.lock", "upload.part", "still.part"]) await writeFile(join(root, "repos", name), "busy");
    fault.mockImplementation((op, path) => {
      if (op === "stat" && /(?:write.lock|upload.part)$/.test(path)) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    });
    const made = await createBackup(root, db);
    const target = await temporaryRoot();
    expect(await restoreBackup(join(root, "backups", made.name), target, false)).toMatchObject({ kind: "restored" });
    expect(await readdir(join(target, "repos"))).toEqual(["HEAD"]);
    expect(await readFile(join(target, "repos", "HEAD"), "utf8")).toBe("saved");
  });

  it("leaves out the lock a running loreserver holds on its stores", async () => {
    const { root, db } = await server();
    const store = join(root, "loreserver", "store", "mutable");
    await mkdir(store, { recursive: true });
    await writeFile(join(store, "lock"), "");
    await writeFile(join(store, "branches"), "main");
    // A file of that name anywhere else is somebody's, and is backed up.
    await writeFile(join(root, "repos", "lock"), "mine");
    // What Windows answers a reader while the lock is held.
    failRead("stat", join(store, "lock"), "EBUSY");
    const made = await createBackup(root, db);
    const target = await temporaryRoot();
    expect(await restoreBackup(join(root, "backups", made.name), target, false)).toMatchObject({ kind: "restored" });
    expect(await readdir(join(target, "loreserver", "store", "mutable"))).toEqual(["branches"]);
    expect(await readFile(join(target, "repos", "lock"), "utf8")).toBe("mine");
  });

  it("reports the database path when the snapshot cannot be read", async () => {
    const { root, db } = await server();
    db.close();
    database = undefined;
    await expect(createBackup(root, db)).rejects.toThrow(join(root, "team.db"));
    expect(await readdir(join(root, "backups"))).toEqual([]);
  });

  it("reports a failed housekeeping tick without pruning, then rotates on success", async () => {
    const { root, db } = await server();
    setPolicy(db, BACKUP_EVERY_HOURS, "1");
    setPolicy(db, BACKUP_KEEP, "1");
    const old = await createBackup(root, db, 1_000);
    const now = Date.now() + 3_600_000;
    const log = vi.fn();
    const housekeeping = new Housekeeping(db);
    housekeeping.add(backupJob(root, log));
    const archive = join(root, "backups", old.name);
    failRead("stat", archive, "EIO");
    await housekeeping.tick(now);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(archive));
    expect(await readdir(join(root, "backups"))).toEqual([old.name]);
    expect(lastScheduledBackup(db)).toEqual({ at: now, error: expect.stringContaining(archive) as string });
    const path = join(root, "repos", "HEAD");
    failRead("stat", path, "EIO");
    await housekeeping.tick(now);
    expect(await readdir(join(root, "backups"))).toEqual([old.name]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(path));
    fault.mockReset();
    await housekeeping.tick(now);
    const backups = await listBackups(root);
    expect(backups).toHaveLength(1);
    expect(backups[0]?.name).not.toBe(old.name);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining("removed 1 old"));
    // The next one that works takes the failure back.
    expect(lastScheduledBackup(db)).toEqual({ at: now });
  });
});

async function restoreFixture() {
  const { root, db } = await server();
  const made = await createBackup(root, db, 1_000);
  db.close();
  database = undefined;
  const archive = join(root, "backups", made.name);
  await writeFile(join(root, "repos", "HEAD"), "current");
  const original = await readFile(join(root, "team.db"));
  async function checkOriginal() {
    expect((await readdir(root)).sort()).toEqual(["backups", "repos", "team.db"]);
    expect(await readFile(join(root, "repos", "HEAD"), "utf8")).toBe("current");
    expect((await readFile(join(root, "team.db"))).equals(original)).toBe(true);
    expect(await readdir(join(root, "backups"))).toEqual([made.name]);
  }
  return { root, archive, checkOriginal };
}

const asideName = "before-restore-19700101-000005";

describe("staged restore", () => {
  it.each(["project", "wrong format", "unsupported version", "missing database", "reserved directory", "skipped entry", "broken gzip", "unfinished tar"])("refuses %s before moving anything", async (kind) => {
    const { root, archive, checkOriginal } = await restoreFixture();
    const bytes = await readFile(archive);
    if (kind === "broken gzip") await writeFile(archive, bytes.subarray(0, -8));
    else if (kind === "unfinished tar") await writeFile(archive, gzipSync(gunzipSync(bytes).subarray(0, -1024)));
    else {
      const manifest = Buffer.from(JSON.stringify({ format: kind === "wrong format" ? "nlteam-project" : "nlteam-backup", version: kind === "unsupported version" ? 2 : 1 }));
      const entries = [{ name: kind === "project" ? "project.json" : "nlteam-backup.json", size: manifest.length, body: manifest }];
      if (kind !== "missing database") entries.push({ name: "team.db", size: 1, body: Buffer.from("x") });
      if (kind === "reserved directory") entries.push({ name: `${asideName}/old`, size: 1, body: Buffer.from("x") });
      if (kind === "skipped entry") entries.push({ name: "../escape", size: 1, body: Buffer.from("x") });
      await writeTarGzFile(entries, archive);
    }
    fault.mockClear();
    const stderr = vi.fn();
    expect(await run(["restore", archive, "--root", root, "--force"], vi.fn(), stderr)).toBe(1);
    expect(stderr).toHaveBeenCalled();
    expect(fault.mock.calls.filter(([op]) => op === "rename")).toEqual([]);
    await checkOriginal();
  });

  it.each(["partial body", "one end block", "orphan PAX header", "complete"])("checks tar entry boundaries on restore: %s", async (kind) => {
    const { root, archive, checkOriginal } = await restoreFixture();
    const { root: source, db } = await server();
    const name = "z".repeat(101); // Force a PAX path before the last file.
    const body = Buffer.alloc(8192);
    body.write("start");
    body.write("last", 7000);
    await writeFile(join(source, name), body);
    const made = await createBackup(source, db);
    const tar = gunzipSync(await readFile(join(source, "backups", made.name)));
    const start = tar.indexOf(body);
    expect(start + body.length + 1024).toBe(tar.length);
    let input = tar;
    if (kind === "partial body") input = tar.subarray(0, start + 4096);
    if (kind === "one end block") input = tar.subarray(0, -512);
    if (kind === "orphan PAX header") input = Buffer.concat([tar.subarray(0, start - 512), Buffer.alloc(1024)]);
    expect(input.subarray(-1024).equals(Buffer.alloc(1024))).toBe(true);
    const compressed = gzipSync(input);
    await writeFile(archive, compressed);
    fault.mockClear();
    const stdout = vi.fn();
    const stderr = vi.fn();
    const code = await run(["restore", archive, "--root", root, "--force"], stdout, stderr);
    if (kind === "complete") {
      expect(code).toBe(0);
      expect((await readFile(join(root, name))).equals(body)).toBe(true);
      return;
    }
    expect(code).toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(root));
    expect(fault.mock.calls.filter(([op]) => op === "rename")).toEqual([]);
    expect((await readFile(archive)).equals(compressed)).toBe(true);
    await checkOriginal();
  });

  it("refuses to switch when the pid file cannot be read", async () => {
    const { root, archive } = await restoreFixture();
    await mkdir(join(root, "team.pid"));
    fault.mockClear();
    expect(await restoreBackup(archive, root, true)).toMatchObject({ kind: "refused" });
    expect(fault.mock.calls.filter(([op]) => op === "rename")).toEqual([]);
    expect(await readFile(join(root, "repos", "HEAD"), "utf8")).toBe("current");
  });

  it("leaves an existing aside directory untouched on a name collision", async () => {
    const { root, archive } = await restoreFixture();
    const aside = join(root, asideName);
    await mkdir(aside);
    await writeFile(join(aside, "marker"), "old");
    fault.mockClear();
    expect(await restoreBackup(archive, root, true, 5_000)).toMatchObject({ kind: "refused" });
    expect(fault.mock.calls.filter(([op]) => op === "rename")).toEqual([]);
    expect(await readFile(join(aside, "marker"), "utf8")).toBe("old");
    expect(await readFile(join(root, "repos", "HEAD"), "utf8")).toBe("current");
    expect((await readFile(archive)).length).toBeGreaterThan(0);
  });

  it("prints the old data location on a successful CLI restore from the same root", async () => {
    const { root, archive } = await restoreFixture();
    const stdout = vi.fn();
    expect(await run(["restore", archive, "--root", root, "--force"], stdout, vi.fn())).toBe(0);
    const names = await readdir(root);
    const aside = names.find((name) => /^before-restore-\d{8}-\d{6}$/.test(name));
    expect(aside).toBeDefined();
    expect(names.sort()).toEqual([aside, "repos", "team.db"]);
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining(join(root, aside!)));
    expect(await readFile(join(root, aside!, "repos", "HEAD"), "utf8")).toBe("current");
    expect(await readFile(join(root, "repos", "HEAD"), "utf8")).toBe("saved");
  });

  it.each(["move aside", "install"])("rolls back a failed %s and reports the original location", async (phase) => {
    const { root, archive, checkOriginal } = await restoreFixture();
    const aside = join(root, asideName);
    const failed = phase === "move aside" ? join(aside, "repos") : join(root, "team.db");
    fault.mockImplementation((op, from, to) => {
      if (op === "rename" && to === failed && !from.startsWith(aside)) throw new Error("switch failed");
    });
    const result = await restoreBackup(archive, root, true, 5_000);
    expect(result).toMatchObject({ kind: "refused", reason: expect.stringContaining(root) });
    expect(result).toMatchObject({ reason: expect.stringContaining("switch failed") });
    await checkOriginal();
  });

  it("keeps the old file in the reported aside directory if rollback itself fails", async () => {
    const { root, archive } = await restoreFixture();
    const aside = join(root, asideName);
    fault.mockImplementation((op, _from, to) => {
      if (op === "rename" && to === join(root, "team.db")) throw new Error("busy");
    });
    const result = await restoreBackup(archive, root, true, 5_000);
    expect(result).toMatchObject({ kind: "refused", reason: expect.stringContaining(aside) });
    expect((await readFile(join(aside, "team.db"))).length).toBeGreaterThan(0);
    expect(await readFile(join(root, "repos", "HEAD"), "utf8")).toBe("current");
  });
});
