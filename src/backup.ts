/**
 * Backups of a whole server, and exports of one project.
 *
 * A backup is a tar.gz of the storage root: the database copied with
 * `VACUUM INTO` (a consistent copy taken while the server runs), the signing
 * keys, the credentials, the TLS material and the repositories. The cache and
 * the logs are left out, since a server rebuilds the one and does not need the
 * other. Backups are written under `<root>/backups/`, and restored only by
 * `nlteam restore` with the server stopped.
 *
 * The repositories are copied file by file while loreserver may be writing,
 * so a backup taken during a push can hold half of that push. Loreserver's
 * store is content-addressed and the half is an object nothing points to yet;
 * the database copy is the part that has to be exact, and is.
 */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Writable } from "node:stream";

import { attachmentsDir, buildsDir } from "./collab/builds.js";
import type { HousekeepingJob } from "./identity/housekeeping.js";
import { BACKUP_EVERY_HOURS, BACKUP_KEEP, policyNumber } from "./identity/policy.js";
import { readSetting, writeSetting } from "./identity/settings.js";
import { extractTarGz, fileBody, writeTarGz, writeTarGzFile, type TarEntry } from "./tar.js";
import { VERSION } from "./version.js";

export const BACKUP_DIR = "backups";
export const PID_FILE = "team.pid";
const DATABASE_FILE = "team.db";
const MANIFEST = "nlteam-backup.json";
/** Top-level names under the root a backup leaves out. */
const LEFT_OUT = new Set([BACKUP_DIR, "cache", "logs", DATABASE_FILE, `${DATABASE_FILE}-wal`, `${DATABASE_FILE}-shm`, PID_FILE]);
const BACKUP_NAME = /^nlteam-backup-\d{8}-\d{6}\.tar\.gz$/;
/** Where `restore --force` moves what a root held, inside that root. */
const ASIDE_PREFIX = "before-restore-";

export interface BackupInfo {
  readonly name: string;
  readonly size: number;
  readonly createdAt: number;
}

function stamp(at: number): string {
  const d = new Date(at);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}-${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readFailure(path: string, cause: unknown): Error {
  return new Error(`cannot back up ${path}: ${message(cause)}`, { cause });
}

/** A backup must supply the bytes promised by its header, even if the source shrinks. */
function backupBody(path: string, size: number): () => AsyncIterable<Buffer> {
  return async function* () {
    let read = 0;
    try {
      for await (const chunk of fileBody(path)()) {
        read += chunk.length;
        yield chunk;
      }
      if (read < size) throw new Error(`read ${read} of ${size} bytes`);
    } catch (error) {
      throw readFailure(path, error);
    }
  };
}

async function* walk(root: string, relative: string, top: boolean): AsyncGenerator<TarEntry> {
  const directory = join(root, relative);
  const names = await readdir(directory).catch((error) => {
    throw readFailure(directory, error);
  });
  for (const name of names.sort()) {
    if (top && (LEFT_OUT.has(name) || name.startsWith(ASIDE_PREFIX))) continue;
    const temporary = name.endsWith(".lock") || name.endsWith(".part");
    const path = relative === "" ? name : `${relative}/${name}`;
    // Held by loreserver for as long as it runs, and on Windows a held lock is one nobody else can
    // read: every backup of a running server failed on it. It says nothing about the data, and
    // loreserver makes it again.
    if (name === "lock" && path.startsWith("loreserver/")) continue;
    const source = join(root, path);
    let info;
    try {
      info = await stat(source);
    } catch (error) {
      if (temporary && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw readFailure(source, error);
    }
    if (info.isDirectory()) {
      yield { name: path, size: 0, directory: true, mtime: info.mtimeMs, mode: 0o700 };
      yield* walk(root, path, false);
    } else if (info.isFile() && !temporary) {
      yield { name: path, size: info.size, mtime: info.mtimeMs, mode: info.mode & 0o777, body: backupBody(source, info.size) };
    }
  }
}

/** A consistent copy of the open database, at this path. */
function copyDatabase(database: DatabaseSync, path: string): void {
  database.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
}

/** Take a backup now. Answers what was written. */
export async function createBackup(root: string, database: DatabaseSync, now = Date.now()): Promise<BackupInfo> {
  const directory = join(root, BACKUP_DIR);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = `nlteam-backup-${stamp(now)}.tar.gz`;
  const id = randomBytes(6).toString("hex");
  const copy = join(directory, `.db-${id}.part`);
  const partial = join(directory, `${name}.${id}.part`);
  try {
    try {
      copyDatabase(database, copy);
    } catch (error) {
      throw readFailure(join(root, DATABASE_FILE), error);
    }
    const copied = await stat(copy).catch((error) => {
      throw readFailure(copy, error);
    });
    const manifest = Buffer.from(JSON.stringify({ format: "nlteam-backup", version: 1, createdAt: now, server: VERSION }, null, 2));
    async function* entries(): AsyncGenerator<TarEntry> {
      yield { name: MANIFEST, size: manifest.length, body: manifest, mtime: now };
      yield { name: DATABASE_FILE, size: copied.size, body: backupBody(copy, copied.size), mtime: now, mode: 0o600 };
      yield* walk(root, "", true);
    }
    await writeTarGzFile(entries(), partial);
    const info = await stat(partial).catch((error) => {
      throw readFailure(partial, error);
    });
    await rename(partial, join(directory, name));
    return { name, size: info.size, createdAt: now };
  } finally {
    await rm(copy, { force: true });
    await rm(partial, { force: true });
  }
}

/** The backups under this root, newest first. */
export async function listBackups(root: string): Promise<BackupInfo[]> {
  let names: string[];
  try {
    names = await readdir(join(root, BACKUP_DIR));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw readFailure(join(root, BACKUP_DIR), error);
    return [];
  }
  const out: BackupInfo[] = [];
  for (const name of names) {
    if (!BACKUP_NAME.test(name)) continue;
    try {
      const info = await stat(join(root, BACKUP_DIR, name));
      out.push({ name, size: info.size, createdAt: info.mtimeMs });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw readFailure(join(root, BACKUP_DIR, name), error);
    }
  }
  return out.sort((a, b) => b.name.localeCompare(a.name));
}

/** The path of a named backup, if it is one of ours and exists. */
export function backupPath(root: string, name: string): string | undefined {
  return BACKUP_NAME.test(name) ? join(root, BACKUP_DIR, name) : undefined;
}

/** Remove all but the newest `keep` backups. Answers how many went. */
export async function pruneBackups(root: string, keep: number): Promise<number> {
  const backups = await listBackups(root);
  let removed = 0;
  for (const old of backups.slice(Math.max(1, keep))) {
    await rm(join(root, BACKUP_DIR, old.name), { force: true });
    removed += 1;
  }
  return removed;
}

/** Where the outcome of the last scheduled backup is kept: a row of its own in `settings`, no setting anybody writes. */
const LAST_SCHEDULED_KEY = "backup.last_scheduled";

/** How the last backup the schedule took went: when, and why it failed if it did. */
export interface ScheduledBackup {
  readonly at: number;
  readonly error?: string;
}

/**
 * How the last scheduled backup went, or undefined before the first.
 *
 * Kept in the database rather than in the process, so that a server restarted
 * after a failure still says so. A schedule that fails is otherwise a line in a
 * log beside a page that says backups are being taken.
 */
export function lastScheduledBackup(database: DatabaseSync): ScheduledBackup | undefined {
  const stored = readSetting(database, LAST_SCHEDULED_KEY);
  if (stored === undefined) return undefined;
  try {
    const read = JSON.parse(stored) as { at?: unknown; error?: unknown };
    if (typeof read.at !== "number") return undefined;
    return { at: read.at, ...(typeof read.error === "string" ? { error: read.error } : {}) };
  } catch {
    return undefined;
  }
}

/** The housekeeping job: a backup when `backup.every_hours` says one is due, then pruning. */
export function backupJob(root: string, log?: (line: string) => void): HousekeepingJob {
  let running = false;
  return async (database: DatabaseSync, now: number) => {
    const hours = policyNumber(database, BACKUP_EVERY_HOURS);
    if (!(hours > 0) || running) return;
    running = true;
    try {
      const newest = (await listBackups(root))[0];
      // A few minutes' slack, so an hourly tick that lands a little early still takes it.
      if (newest !== undefined && now - newest.createdAt < hours * 3_600_000 - 5 * 60_000) return;
      const made = await createBackup(root, database, now);
      const removed = await pruneBackups(root, policyNumber(database, BACKUP_KEEP));
      writeSetting(database, LAST_SCHEDULED_KEY, JSON.stringify({ at: now }), now);
      log?.(`team: scheduled backup ${made.name} (${made.size} bytes)${removed > 0 ? `, removed ${removed} old` : ""}`);
    } catch (error) {
      log?.(`team: scheduled backup failed: ${message(error)}`);
      try {
        writeSetting(database, LAST_SCHEDULED_KEY, JSON.stringify({ at: now, error: message(error).slice(0, 500) }), now);
      } catch {
        // The database is what failed: the line above says so, and what it threw goes on to the caller.
      }
      throw error;
    } finally {
      running = false;
    }
  };
}

/* ------------------------------------------------------------- the pid file */

/** Note that a server is running under this root, for `nlteam restore` to see. */
export async function writePidFile(root: string): Promise<void> {
  await writeFile(join(root, PID_FILE), `${process.pid}\n`, { mode: 0o600 });
}

export async function removePidFile(root: string): Promise<void> {
  try {
    const text = await readFile(join(root, PID_FILE), "utf-8");
    if (Number(text.trim()) === process.pid) await rm(join(root, PID_FILE), { force: true });
  } catch {
    // Already gone.
  }
}

/** The pid of a server running under this root, if there is one. */
export async function runningServer(root: string): Promise<number | undefined> {
  let pid: number;
  try {
    pid = Number((await readFile(join(root, PID_FILE), "utf-8")).trim());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  // Ourselves: a server stopped without removing its file, in a container where
  // every process is pid 1 and this one, run to restore, has inherited its number.
  if (pid === process.pid) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    // EPERM: it is there and belongs to somebody else, which is still running.
    return (error as NodeJS.ErrnoException).code === "EPERM" ? pid : undefined;
  }
}

/* ----------------------------------------------------------------- restore */

export type RestoreOutcome =
  | { readonly kind: "restored"; readonly files: number; readonly bytes: number; readonly movedAside?: string }
  | { readonly kind: "refused"; readonly reason: string };

/** Never replace an entry left in place by a failed move or created during restore. */
async function moveEntry(from: string, to: string, name: string): Promise<void> {
  const destination = join(to, name);
  try {
    await lstat(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await rename(join(from, name), destination);
    return;
  }
  throw new Error(`${destination} already exists`);
}

/** Keep the mounted root in place. Undo completed moves in reverse order on failure. */
async function installRestore(target: string, stage: string, existing: string[], incoming: string[], now: number): Promise<string | undefined> {
  const aside = join(target, `${ASIDE_PREFIX}${stamp(now)}`);
  const moved: string[] = [];
  const installed: string[] = [];
  if (existing.length > 0) await mkdir(aside, { mode: 0o700 });
  try {
    for (const name of existing) {
      await moveEntry(target, aside, name);
      moved.push(name);
    }
    for (const name of incoming) {
      await moveEntry(stage, target, name);
      installed.push(name);
    }
    return existing.length > 0 ? aside : undefined;
  } catch (error) {
    const failures: string[] = [];
    for (const name of installed.reverse()) {
      await moveEntry(target, stage, name).catch((cause) => failures.push(message(cause)));
    }
    for (const name of moved.reverse()) {
      await moveEntry(aside, target, name).catch((cause) => failures.push(message(cause)));
    }
    if (existing.length > 0 && failures.length === 0) await rmdir(aside).catch((cause) => failures.push(message(cause)));
    const location = failures.length === 0 ? `original data restored at ${target}`
      : `rollback incomplete (${failures.join(", ")}); check ${target}${existing.length > 0 ? ` and ${aside}` : ""} for original data`;
    throw new Error(`restore switch failed: ${message(error)}; ${location}`, { cause: error });
  }
}

/** Stage on the mounted volume, including when the archive is in the root's own backups. */
export async function restoreBackup(archive: string, root: string, force: boolean, now = Date.now()): Promise<RestoreOutcome> {
  const target = resolve(root);
  const source = resolve(archive);
  let stage: string | undefined;
  try {
    const pid = await runningServer(target);
    if (pid !== undefined) {
      return { kind: "refused", reason: `a server is running under ${target} (pid ${pid}); stop it first` };
    }
    if (!(await stat(source)).isFile()) throw new Error(`${source} is not a file`);
    await mkdir(target, { recursive: true, mode: 0o700 });
    const existing = (await readdir(target)).sort();
    if (existing.length > 0 && !force) {
      return { kind: "refused", reason: `${target} is not empty; pass --force to move what is there aside first` };
    }
    stage = await mkdtemp(join(target, `${ASIDE_PREFIX}staging-`));
    const result = await extractTarGz(source, stage);
    if (result.skipped > 0) throw new Error(`cannot restore ${result.skipped} skipped archive entries`);
    const manifestPath = join(stage, MANIFEST);
    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf-8")) as { format?: string; version?: number };
      if (manifest.format !== "nlteam-backup" || manifest.version !== 1) throw new Error("unsupported manifest");
    } catch {
      throw new Error("that archive is not a supported nlteam backup (missing or invalid manifest)");
    }
    const db = await lstat(join(stage, DATABASE_FILE));
    if (!db.isFile() || db.size === 0) throw new Error(`invalid ${DATABASE_FILE} in backup`);
    await rm(manifestPath);
    const incoming = (await readdir(stage)).sort();
    if (incoming.some((name) => name.startsWith(ASIDE_PREFIX))) throw new Error("reserved restore directory in backup");
    const stagingName = basename(stage);
    const current = (await readdir(target)).filter((name) => name !== stagingName).sort();
    if (current.length !== existing.length || current.some((name, i) => name !== existing[i]) || await runningServer(target) !== undefined) {
      throw new Error(`${target} changed during restore`);
    }
    const movedAside = await installRestore(target, stage, existing, incoming, now);
    return { kind: "restored", files: result.files, bytes: result.bytes, ...(movedAside === undefined ? {} : { movedAside }) };
  } catch (error) {
    return { kind: "refused", reason: `cannot restore ${archive} under ${target}: ${message(error)}` };
  } finally {
    if (stage !== undefined) await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

/* ---------------------------------------------------------- project export */

/**
 * Columns never exported, whatever table they are in: hashes of tokens and
 * anything named a secret. A net under the rules below, not instead of them.
 */
const HIDDEN_COLUMN = /hash|secret|password/i;

function jsonValue(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Uint8Array) return { base64: Buffer.from(value).toString("base64") };
  return value;
}

/** What a project's export takes of one table. */
export interface ProjectExportRule {
  /** Which rows: what follows WHERE, with one `?` where the project's id goes. */
  readonly rows: string;
  /** Columns left out, beyond the ones {@link HIDDEN_COLUMN} hides everywhere. */
  readonly without?: readonly string[];
  /** Columns that are exported as something less than what is stored. */
  readonly rewrite?: Readonly<Record<string, (value: unknown) => unknown>>;
}

/**
 * Where an address is, without the part of it that opens the door.
 *
 * A chat service's webhook address is the credential for posting to it: the
 * token is in its path or its query. The origin says which service a webhook
 * posts to, which is what an export is read for, and nothing that lets its
 * reader post there. An address that cannot be read as one is not shown at all.
 */
function originOf(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    const { origin } = new URL(value);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

const OF_THE_PROJECT = "project_id = ?";

/**
 * What a project's export holds: a rule for each table it takes anything from.
 *
 * ⚠ **A table that is not named here is not exported.** The export used to
 * take every table with a `project_id` column, whole, and an export is its
 * owner's to download: so an owner was handed the to-dos other members had kept
 * private (which this server answers to their owner and nobody else), what it
 * had told each of them, what each was watching, and the full address of every
 * webhook. Being about a project is not being the project's. What is exported
 * is what the project's members share, and each table is here because somebody
 * decided it is that.
 *
 * A table added tomorrow is left out until it is given a rule here or a reason
 * in {@link PROJECT_EXPORT_LEFT_OUT}; tests/security.test.ts fails until it has
 * one or the other, so the question is asked rather than answered by default.
 */
export const PROJECT_EXPORT: Readonly<Record<string, ProjectExportRule>> = {
  projects: { rows: "id = ?" },
  project_members: { rows: OF_THE_PROJECT },
  // Asked of the project's owners, who are the ones exporting it.
  access_requests: { rows: OF_THE_PROJECT },

  threads: { rows: OF_THE_PROJECT },
  // A thread owns its comments. Preserve reply order even when timestamps tie.
  comments: { rows: "thread_id IN (SELECT id FROM threads WHERE project_id = ?) ORDER BY thread_id, created_at, rowid" },
  overlay: { rows: OF_THE_PROJECT },
  chat_messages: { rows: OF_THE_PROJECT },
  reactions: { rows: OF_THE_PROJECT },

  reviews: { rows: OF_THE_PROJECT },
  milestones: { rows: OF_THE_PROJECT },
  approvals: { rows: OF_THE_PROJECT },
  approval_history: { rows: OF_THE_PROJECT },
  asset_locks: { rows: OF_THE_PROJECT },
  glossary: { rows: OF_THE_PROJECT },
  voice_lines: { rows: OF_THE_PROJECT },

  builds: { rows: OF_THE_PROJECT },
  attachments: { rows: OF_THE_PROJECT },
  // Without its token's hash, which HIDDEN_COLUMN takes.
  share_links: { rows: OF_THE_PROJECT },

  doc_effects: { rows: OF_THE_PROJECT },
  doc_snapshots: { rows: OF_THE_PROJECT },
  doc_versions: { rows: OF_THE_PROJECT },

  // A private row is its account's alone: a private to-do made or finished. Zero is the only
  // value that says a row is not one.
  activity: { rows: "project_id = ? AND private = 0" },
  // Only the ones shown to the project. Anything that is not `project` is read as private
  // everywhere else (src/collab/todos.ts), so it is here too.
  todos: { rows: "project_id = ? AND visibility = 'project'" },

  // Without its signing secret, which HIDDEN_COLUMN takes, and with its address as an origin.
  webhooks: { rows: OF_THE_PROJECT, rewrite: { url: originOf } },
  // Through the webhook and not by `project_id`, which here is the project an event was about:
  // a webhook an operator made for every project sends this project's events too, and what it
  // was sent is the operator's. Without the signature, which is made with the secret.
  webhook_deliveries: { rows: "webhook_id IN (SELECT id FROM webhooks WHERE project_id = ?)", without: ["signature"] },
};

const ONE_ACCOUNTS = "it is one account's, whatever project it is about";
const THE_SERVERS = "it is about this server and its accounts, not about a project";
const WORKING_STATE = "it is this server's working state, and says nothing a member wrote";

/**
 * The tables a project's export takes nothing from, and why. Every table this
 * server keeps is in this list or in {@link PROJECT_EXPORT}.
 */
export const PROJECT_EXPORT_LEFT_OUT: Readonly<Record<string, string>> = {
  // These name a project and are still not the project's.
  notifications: "what one account was told is that account's to read",
  watches: "what an account watches is its own business",
  watch_touched: "it is the bookkeeping for watches, and says which scenes somebody watches",
  project_cleanup: WORKING_STATE,

  saved_filters: ONE_ACCOUNTS,
  notification_prefs: ONE_ACCOUNTS,
  push_subscriptions: ONE_ACCOUNTS,
  studio_configs: ONE_ACCOUNTS,
  account_policies: ONE_ACCOUNTS,

  users: THE_SERVERS,
  user_groups: THE_SERVERS,
  user_totp: THE_SERVERS,
  recovery_codes: THE_SERVERS,
  password_resets: THE_SERVERS,
  api_tokens: THE_SERVERS,
  web_sessions: THE_SERVERS,
  oauth_codes: THE_SERVERS,
  oauth_devices: THE_SERVERS,
  oauth_grants: THE_SERVERS,
  oauth_refresh_spent: THE_SERVERS,
  sso_subjects: THE_SERVERS,
  settings: THE_SERVERS,
  policy_templates: THE_SERVERS,
  project_templates: THE_SERVERS,
  decisions: "the audit log is the operators', and it names accounts and projects of every kind",

  client_writes: WORKING_STATE,
  schema_version: WORKING_STATE,
};

/** What a project's members share of what this server keeps about it, table by table. */
export function projectRows(database: DatabaseSync, projectId: string): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;
  for (const name of Object.keys(PROJECT_EXPORT).sort()) {
    const rule = PROJECT_EXPORT[name];
    if (rule === undefined) continue;
    const columns = (database.prepare(`PRAGMA table_info(${quoted(name)})`).all() as Array<{ name: string }>).map((c) => c.name);
    const shown = columns.filter((column) => !HIDDEN_COLUMN.test(column) && rule.without?.includes(column) !== true);
    // A table this build has a rule for and this database does not have: nothing to take.
    if (shown.length === 0) continue;
    const rows = database
      .prepare(`SELECT ${shown.map(quoted).join(", ")} FROM ${quoted(name)} WHERE ${rule.rows}`)
      .all(projectId) as Array<Record<string, unknown>>;
    if (rows.length === 0) continue;
    out[name] = rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([column, value]) => {
          // Its own entry and not one it inherits: a column may be called anything.
          const rewrite = rule.rewrite !== undefined && Object.hasOwn(rule.rewrite, column) ? rule.rewrite[column] : undefined;
          return [column, jsonValue(rewrite === undefined ? value : rewrite(value))];
        }),
      ),
    );
  }
  return out;
}

const EXPORT_README = `This is an export of one NarraLeaf Team project.

project.json   what this server keeps about the project that its members
               share, table by table (members, comments, to-dos, milestones,
               reviews, chat, builds...). Left out: what is one account's
               alone (to-dos kept private, notifications, what each member
               watches), token hashes and secrets. A webhook is given by
               the service it posts to, not by its whole address.
builds/        the play builds uploaded to the project
attachments/   the pictures put beside comments

The project's files themselves are in its repository: clone it with Studio
or lore from the address the project page shows, to have every revision.
`;

/** Stream a project's export as a tar.gz. */
export async function exportProject(root: string, database: DatabaseSync, projectId: string, destination: Writable, now = Date.now()): Promise<void> {
  const rows = Buffer.from(JSON.stringify({ format: "nlteam-project", version: 1, exportedAt: now, server: VERSION, tables: projectRows(database, projectId) }, null, 2));
  const readme = Buffer.from(EXPORT_README);
  async function* entries(): AsyncGenerator<TarEntry> {
    yield { name: "README.txt", size: readme.length, body: readme, mtime: now };
    yield { name: "project.json", size: rows.length, body: rows, mtime: now };
    for (const [folder, directory] of [["builds", buildsDir(root, projectId)], ["attachments", attachmentsDir(root, projectId)]] as const) {
      let names: string[] = [];
      try {
        names = (await readdir(directory)).sort();
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.endsWith(".part")) continue;
        const path = join(directory, name);
        const info = await stat(path).catch(() => undefined);
        if (info === undefined || !info.isFile()) continue;
        yield { name: `${folder}/${name}`, size: info.size, mtime: info.mtimeMs, body: fileBody(path) };
      }
    }
  }
  await writeTarGz(entries(), destination);
}
