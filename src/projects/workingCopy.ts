/**
 * The project authority's working copy: where a team project's current state
 * becomes a history version.
 *
 * The authority holds a project's documents and applies every edit to them
 * (src/authority/). What it holds is put into the repository as an ordinary
 * revision - a snapshot - so the history is still Lore's history, every
 * revision is still one any Studio can open, and restoring one is reading it
 * back. This module is the Lore half of that: a checked-out clone of the
 * project, the files written into it, and stage, commit, flush, push.
 *
 * It holds the rule the read cache holds (./cache.ts): **the working copy is
 * Team's own clone, reached over the network, and never the store loreserver
 * is serving.** Its path comes from {@link authorityWorkingCopyPath} and from
 * nowhere else.
 *
 * And it is disposable the same way. Everything in it is either already in
 * the repository or still in the authority, so on any failure it is thrown
 * away and cloned again next time - which is also the whole answer to a push
 * the remote refused: the local commit goes with the directory, and the next
 * snapshot writes the authority's state on top of whatever the remote holds.
 *
 * One writer per project. The repository lock is exclusive and blocking, even
 * within one process, so two snapshots of one project must never overlap; the
 * caller serialises them (see {@link commitSnapshot}).
 */
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import { forLog } from "../identity/audit.js";
import type { LoreGlobals } from "../lore/call.js";
import {
  cloneRepository,
  commitStaged,
  flushRepository,
  loginWithToken,
  pushBranch,
  releaseRepository,
  revisionHistory,
  stagePaths,
  syncRevision,
} from "../lore/verbs.js";
import { authorityWorkingCopyPath, onlineGlobals, repositoryUrl, type CheckoutOptions } from "./cache.js";
import { reachesRepositoryState } from "../authority/filePath.js";
import { listCheckedOutFiles } from "../authority/projectFiles.js";
import { isProjectDocumentPath, isWholeFilePath, parseProjectFile, serializeProjectFile } from "../../studio-kernel/vendor/kernel.js";

export interface WorkingCopyOptions extends CheckoutOptions {
  /**
   * Remove project documents the snapshot does not name - a story deleted since the last version.
   * Only project documents and files that travel whole are ever removed, and never one the
   * snapshot was told to keep; nothing else is touched.
   */
  readonly removeMissing?: boolean;
}

export interface WorkingCopy {
  /** The checked-out directory. */
  readonly path: string;
  readonly remoteUrl: string;
  /** True when this call cloned it rather than syncing one already there. */
  readonly cloned: boolean;
}

/**
 * The marker beside a working copy that holds what the remote holds: one that
 * finished cloning, and is not in the middle of being changed.
 *
 * It is taken away before the first file of a version is written and put back
 * once the version is pushed. A process that ends in between leaves files, or a
 * commit, that the repository never received; without this the next start read
 * them as the project's latest version, found nothing left to save, and the
 * edits were gone the next time the copy was made again.
 */
function readyMarker(path: string): string {
  return `${path}.ready`;
}

/**
 * What the marker says. Releases up to 1.1.2 left an empty one in place while they wrote, so theirs
 * says nothing about whether the copy was finished with: such a copy is made again once.
 */
const READY = "whole\n";

async function isReady(path: string): Promise<boolean> {
  return (await readFile(readyMarker(path), "utf8").catch(() => undefined)) === READY;
}

function globalsFor(path: string, options: WorkingCopyOptions): LoreGlobals {
  return onlineGlobals(path, options.identity);
}

/**
 * Make sure a project has a working copy at the latest revision.
 *
 * A repository nobody has pushed to yet is cloned like any other, and the
 * authority's first snapshot commits and pushes from that clone - measured
 * against loreserver 0.8.6, it lands on the branch the server registered.
 * (Making a fresh local repository addressed at the remote instead does not
 * work: its `main` is a different branch from the one registration made, and
 * the push is refused with "Branch main already exists".) What an empty clone
 * cannot do is sync - it has no remote revision to sync from - and a failed
 * sync here throws the copy away and clones again, which is the same answer.
 */
export async function ensureWorkingCopy(options: WorkingCopyOptions): Promise<WorkingCopy> {
  const path = authorityWorkingCopyPath(options.root, options.projectId);
  const remoteUrl = repositoryUrl(options.remote, options.projectName);
  const globals = globalsFor(path, options);

  if (options.token !== undefined) {
    // Harmless against a loreserver that asks nobody; see ensureCheckout.
    await loginWithToken(globals, {
      remoteUrl,
      token: options.token,
      ...(options.authUrl === undefined ? {} : { authUrl: options.authUrl }),
    }).catch(() => undefined);
  }

  if ((await isReady(path)) && existsSync(join(path, ".lore"))) {
    try {
      await syncRevision(globals);
      return { path, remoteUrl, cloned: false };
    } catch {
      // Whatever went wrong, a fresh clone is the answer to it.
      await discardWorkingCopy(options.root, options.projectId);
    }
  }

  await releaseRepository(globals).catch(() => undefined);
  await rm(readyMarker(path), { force: true });
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true });
  try {
    await cloneRepository(globals, { repositoryUrl: remoteUrl, checkout: true });
  } catch (error) {
    await releaseRepository(globals).catch(() => undefined);
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  await writeFile(readyMarker(path), READY, "utf8");
  return { path, remoteUrl, cloned: true };
}

/**
 * Every revision a working copy's branch holds, newest first.
 *
 * Asked with the remote in reach: a copy that was only just cloned holds its
 * files and not its history, and offline the question fails with "Not found".
 */
export async function workingCopyHistory(copy: WorkingCopy, options: WorkingCopyOptions): Promise<string[]> {
  const entries = await revisionHistory(globalsFor(copy.path, options));
  return entries.map((entry) => entry.revision).reverse();
}

/** The revision a working copy stands at, or undefined for one with none yet. */
export async function workingCopyHead(copy: WorkingCopy, options: WorkingCopyOptions): Promise<string | undefined> {
  return (await workingCopyHistory(copy, options))[0];
}

/** One file of a working copy, as text, or undefined when there is no such file. */
export async function readWorkingFile(copy: WorkingCopy, relativePath: string): Promise<string | undefined> {
  return (await readWorkingBytes(copy, relativePath))?.toString("utf8");
}

/** One file of the working copy as bytes, or undefined when it is not there. */
export async function readWorkingBytes(copy: WorkingCopy, relativePath: string): Promise<Buffer | undefined> {
  try {
    return await readFile(inside(copy.path, relativePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/** A file a snapshot writes as bytes that came through the blob store, over whatever was at its path. */
export interface SnapshotBlobInput {
  readonly path: string;
  readonly bytes: Buffer;
}

export interface SnapshotResult {
  /** The revision the snapshot made, absent when nothing had changed. */
  readonly revision?: string;
  /** The files that differed from the latest revision and were committed. */
  readonly changed: readonly string[];
}

/** Snapshots in flight, by working copy, so two of one project never overlap. */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Write a project's current state into its working copy and commit it as one
 * revision, then push it.
 *
 * `files` maps project-relative paths to their full text. Only files whose
 * text differs from the latest revision are written and staged, and a
 * snapshot with nothing to say commits nothing - so an idle project's
 * periodic snapshot is free and leaves no empty revisions behind.
 *
 * On any failure after the clone the working copy is thrown away: a commit
 * that could not be pushed must not linger to diverge from the remote, and
 * the authority still holds everything that was in it.
 */
export async function commitSnapshot(
  options: WorkingCopyOptions,
  files: ReadonlyMap<string, string | Buffer>,
  message: string,
  blobs: ReadonlyArray<SnapshotBlobInput> = [],
  keep: ReadonlySet<string> = new Set(),
): Promise<SnapshotResult> {
  const key = authorityWorkingCopyPath(options.root, options.projectId);
  const previous = inFlight.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => snapshotOnce(options, files, message, blobs, keep));
  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === run) {
      inFlight.delete(key);
    }
  }
}

async function snapshotOnce(
  options: WorkingCopyOptions,
  files: ReadonlyMap<string, string | Buffer>,
  message: string,
  blobs: ReadonlyArray<SnapshotBlobInput>,
  keep: ReadonlySet<string>,
): Promise<SnapshotResult> {
  const copy = await ensureWorkingCopy(options);
  const globals = globalsFor(copy.path, options);
  try {
    const changed: string[] = [];
    const real: RealDirectories = new Set();
    let writing = false;
    const beforeWriting = async (): Promise<void> => {
      if (!writing) {
        writing = true;
        await rm(readyMarker(copy.path), { force: true });
      }
    };
    for (const [relativePath, content] of files) {
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      // Asked before the comparison below and not only before the write: seeing whether there is
      // anything to write is a read, and what a link points at is not this project's to read.
      const absolute = writable(copy.path, relativePath, real);
      const present = await readWorkingBytes(copy, relativePath);
      if (present !== undefined && (present.equals(bytes) || saysTheSame(relativePath, present, bytes))) {
        continue;
      }
      await beforeWriting();
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, bytes);
      changed.push(relativePath);
    }
    // Files that travelled through the blob store, written as bytes over whatever was there.
    //
    // ❗ **A file already at the path says nothing of whose bytes it holds.** An asset's content is
    // named by the asset's id, so replacing an image puts new bytes at the path the old ones are
    // at. Left alone because it was there - it was once taken to be named by its digest - every
    // version saved after a replacement held the new record over the old bytes, and whoever cloned
    // the project got those. Only the same bytes are left alone, so the same transfer coming round
    // again (after a restart, say) writes nothing and makes no version.
    for (const blob of blobs) {
      // Bytes a client sent, at a path that began as a client's: never into what the repository
      // keeps for itself beside the project. Whoever built the list has asked already; this is
      // the write, so it is asked here again.
      if (reachesRepositoryState(blob.path)) {
        throw new Error("not a path a file's bytes are written at: it is the repository's own");
      }
      const absolute = writable(copy.path, blob.path, real);
      const bytes = blob.bytes;
      if (await leftAsItIs(absolute, bytes)) {
        continue;
      }
      await beforeWriting();
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, bytes);
      changed.push(blob.path);
    }
    // A document the authority no longer holds - a deleted story - goes from the working copy too.
    for (const relativePath of options.removeMissing === true ? await documentsNotIn(copy, files, keep, blobs) : []) {
      await beforeWriting();
      await rm(writable(copy.path, relativePath, real), { force: true });
      changed.push(relativePath);
    }
    if (changed.length === 0) {
      return { changed };
    }

    await stagePaths(globals, changed.map((relativePath) => inside(copy.path, relativePath)));
    const committed = await commitStaged(globals, message);
    await flushRepository(globals);
    await pushBranch(globals);
    await writeFile(readyMarker(copy.path), READY, "utf8");
    return { revision: committed.revision, changed };
  } catch (error) {
    await discardWorkingCopy(options.root, options.projectId);
    throw error;
  } finally {
    await releaseRepository(globals).catch(() => undefined);
  }
}

/**
 * Whether what is at a path is not to be written over with `bytes`: it is those bytes already, or
 * it is not a file - a folder where an asset kept as one has its files, which a single file is not
 * written through.
 *
 * The length is asked first, so a file that plainly differs is never read to find that out: an
 * asset is as large as its author made it.
 */
async function leftAsItIs(absolute: string, bytes: Buffer): Promise<boolean> {
  let present;
  try {
    present = await stat(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
  if (!present.isFile()) {
    return true;
  }
  return present.size === bytes.length && (await readFile(absolute)).equals(bytes);
}

/** A repository that already has a revision, so it is not one a first version can be put into. */
export class RepositoryNotEmptyError extends Error {
  constructor() {
    super("this project already holds a version");
    this.name = "RepositoryNotEmptyError";
  }
}

/**
 * Put a project's first version into its repository: the files `write` puts
 * into the working copy, committed and pushed as one revision.
 *
 * For a project made from a package, whose files arrive as bytes on this
 * server's disk rather than through the authority. `write` is handed a way to
 * turn a project-relative path into a path inside the working copy (checked the
 * way every other write here is) and answers the paths it wrote, so a project's
 * assets are copied file to file rather than held in memory.
 *
 * **Only into a repository with no revision yet**, and that is asked of the
 * clone itself rather than of anything this server remembers: a Studio may have
 * pushed to the repository directly, and a first version written over somebody
 * else's would be a second history nobody asked for. The question and the
 * commit sit in the same serialised turn as every snapshot of the project, so
 * nothing commits between them.
 */
export async function seedWorkingCopy(
  options: WorkingCopyOptions,
  write: (place: (relativePath: string) => string) => Promise<readonly string[]>,
  message: string,
): Promise<SnapshotResult> {
  const key = authorityWorkingCopyPath(options.root, options.projectId);
  const previous = inFlight.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => seedOnce(options, write, message));
  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === run) {
      inFlight.delete(key);
    }
  }
}

async function seedOnce(
  options: WorkingCopyOptions,
  write: (place: (relativePath: string) => string) => Promise<readonly string[]>,
  message: string,
): Promise<SnapshotResult> {
  const copy = await ensureWorkingCopy(options);
  const globals = globalsFor(copy.path, options);
  try {
    if ((await workingCopyHead(copy, options)) !== undefined) {
      throw new RepositoryNotEmptyError();
    }
    await rm(readyMarker(copy.path), { force: true });
    const real: RealDirectories = new Set();
    const changed = await write((relativePath) => writable(copy.path, relativePath, real));
    if (changed.length === 0) {
      await writeFile(readyMarker(copy.path), READY, "utf8");
      return { changed: [] };
    }
    await stagePaths(globals, changed.map((relativePath) => inside(copy.path, relativePath)));
    const committed = await commitStaged(globals, message);
    await flushRepository(globals);
    await pushBranch(globals);
    await writeFile(readyMarker(copy.path), READY, "utf8");
    return { revision: committed.revision, changed };
  } catch (error) {
    // The same rule as a snapshot: a commit that could not be pushed must not linger. A refusal
    // because the repository already had a version wrote nothing, so the copy is fine to keep.
    if (!(error instanceof RepositoryNotEmptyError)) {
      await discardWorkingCopy(options.root, options.projectId);
    }
    throw error;
  } finally {
    await releaseRepository(globals).catch(() => undefined);
  }
}

/**
 * Whether a document already in the repository says what is about to be written, in an older format.
 *
 * Reading a document brings it up to the format this server's kernel writes, so an untouched story
 * differs from its own file after an upgrade. Writing it would change nothing in it and would keep
 * every Studio older than that format from opening the project; it is written in the new format once
 * somebody edits it.
 */
function saysTheSame(relativePath: string, present: Buffer, next: Buffer): boolean {
  if (!isProjectDocumentPath(relativePath)) {
    return false;
  }
  try {
    const read = parseProjectFile(relativePath, present.toString("utf8"));
    return serializeProjectFile(relativePath, read) === next.toString("utf8");
  } catch {
    return false;
  }
}

async function documentsNotIn(
  copy: WorkingCopy,
  files: ReadonlyMap<string, unknown>,
  keep: ReadonlySet<string>,
  blobs: ReadonlyArray<SnapshotBlobInput>,
): Promise<string[]> {
  const written = new Set(blobs.map((blob) => blob.path));
  return (await listCheckedOutFiles(copy.path)).filter((path) =>
    (isProjectDocumentPath(path) || isWholeFilePath(path)) && !files.has(path) && !keep.has(path) && !written.has(path));
}

/** Throw one project's working copy away. The next snapshot clones it again. */
export async function discardWorkingCopy(root: string, projectId: string): Promise<void> {
  const path = authorityWorkingCopyPath(root, projectId);
  await releaseRepository({ repositoryPath: path, offline: true }).catch(() => undefined);
  await rm(readyMarker(path), { force: true });
  await rm(path, { recursive: true, force: true });
}

/**
 * A project-relative path, resolved inside the working copy, or an error.
 *
 * The paths come from Studio's kernel, but a path that climbed out of the
 * working copy would be a write anywhere on the server's disk, so it is
 * checked here rather than trusted.
 *
 * ⚠ This is a check of the text and of nothing else. It is enough for a path
 * that is only named (to stage it) and not enough for one that is about to be
 * written, read or removed: see {@link writable}.
 */
function inside(root: string, relativePath: string): string {
  const absolute = join(root, relativePath);
  if (relativePath.startsWith("/") || relativePath.includes("\0") || !absolute.startsWith(root + sep)) {
    throw new Error(`not a path inside the project: ${relativePath}`);
  }
  return absolute;
}

/**
 * The directories of one working copy already found to be real, during one
 * snapshot or one first version.
 *
 * Only for the length of that one turn, in which nothing but this module
 * writes to the working copy and what it makes is directories and files. It is
 * what keeps a project of a hundred thousand assets from asking about `assets`
 * a hundred thousand times.
 */
type RealDirectories = Set<string>;

/**
 * A project-relative path this server is about to write, as a place inside the
 * working copy; or an error, when getting there would follow a link.
 *
 * {@link inside} reads the path as text. The operating system does not: it
 * follows whatever is on the disk, and a working copy is a checkout of a
 * repository its editors push to. If the version-control library checks a link
 * entry out as a real link, a link committed at `editor` makes
 * `editor/story/index.json` a file somewhere else, and `mkdir` and `writeFile`
 * go there without a word, as this server's user. Whether the library does that
 * is not something this server can be sure of from one version to the next, so
 * it is not relied on either way.
 *
 * Every name on the way that already exists is looked at with `lstat`, which
 * answers about the entry itself and not about what it points to, and a link
 * anywhere among them is a refusal that names it: the directories, and the file
 * as well, since writing to a link is writing to what it points at. A junction
 * on Windows is reported as a link by the same call. A name that does not exist
 * yet ends the walk, because nothing below it exists either and what is made
 * there will be made by this module.
 *
 * Refused rather than repaired. Taking the link away and writing a real file in
 * its place would work, and would also commit over something an editor
 * committed on purpose; the error says where the link is, and removing it is a
 * change to the project that belongs in the project's history.
 *
 * ⚠ Synchronous on purpose. A first version's writer is handed a plain function
 * from a path to a place ({@link seedWorkingCopy}), so this has to be answerable
 * without waiting. What it costs is an `lstat` or two between the awaits of
 * writing a file, with every directory asked about once a turn.
 */
function writable(root: string, relativePath: string, real: RealDirectories): string {
  const absolute = inside(root, relativePath);
  const names = relative(root, absolute).split(sep);
  let current = root;
  for (const [index, name] of names.entries()) {
    current = join(current, name);
    if (real.has(current)) {
      continue;
    }
    let found;
    try {
      found = lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        // Nothing here, so nothing below it. `ENOTDIR` is a file where a directory was wanted,
        // which is the write's own error to report.
        return absolute;
      }
      throw error;
    }
    if (found.isSymbolicLink()) {
      throw new Error(
        `not written: ${forLog(names.slice(0, index + 1).join("/"))} in this project is a symbolic link, and nothing is written through one (${forLog(relativePath)})`,
      );
    }
    if (found.isDirectory()) {
      real.add(current);
    }
  }
  return absolute;
}
