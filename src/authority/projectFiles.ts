/**
 * A team project's documents, between its files and its authority.
 *
 * Reading starts an authority from a project as a revision holds it: every file the kernel calls a
 * project document, parsed the way Studio parses it (stories migrated, a newer Studio's document
 * refused by name). Writing is the authority's own `serialize`, which is what a snapshot commits.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { isProjectDocumentPath, isWholeFilePath, parseProjectFile, type HeldFile } from "../../studio-kernel/vendor/kernel.js";
import { forLog } from "../identity/audit.js";

/** Reads one project-relative file, or answers undefined when it is not there. */
export type ProjectFileReader = (relativePath: string) => Promise<Buffer | string | undefined>;

/**
 * One file a project is loaded from, and how big the place it is listed in says it is: a
 * directory entry for a working copy, the tree for a revision. Known before the file is read,
 * which is the point of it.
 */
export interface ProjectFileEntry {
  /** Project-relative, with forward slashes. */
  readonly path: string;
  readonly size: number;
}

/**
 * The largest whole file the authority keeps in memory. A larger one is held as a note of its digest
 * - "as the last saved version has it" - until somebody replaces it.
 */
export const HELD_FILE_LIMIT = 4 * 1024 * 1024;

/**
 * The largest document the authority reads, in bytes.
 *
 * A document is fetched whole, parsed whole, and held for as long as its project is loaded. Until
 * this was asked first, how much that allocated was decided by whoever last pushed to the
 * repository: one very large `editor/....json` was read and handed to `JSON.parse` every time the
 * project's authority loaded, and a process that runs out of heap does not refuse anything. It is
 * checked against the size the listing gives, so a document past it is never asked for.
 *
 * Sixty-four mebibytes, and the number comes from what a document can honestly be. Unlike a project
 * file, a document grows with its project. Studio's own template writes 289 bytes for an entry in
 * an asset register and 584 for a block of a story, so a register with an entry for every one of
 * the 200,000 files a revision may hold before this server stops walking it (`TREE_ENTRY_LIMIT` in
 * ../projects/read.ts) is 55 MiB, and a single story of this size is 115,000 blocks. Nothing a
 * project keeps is past it, which is what makes leaving out anything that is safe to do without
 * asking.
 *
 * ⚠ It is a ceiling on one file, and it is not a bound on what a project costs to load. The same
 * bytes cut into documents that each fit are still all read, and bytes are a poor measure of a
 * parsed document: an array of empty objects was measured at 22 bytes of heap for each byte of file,
 * so one document at this limit, written to cost the most, is 1.4 GiB. What this ends is the single
 * file of any size at all.
 */
export const DOCUMENT_BYTES_LIMIT = 64 * 1024 * 1024;

/** A whole file's bytes as the authority holds them: text when it is text, base64 otherwise. */
export function heldFileOf(bytes: Buffer): HeldFile {
  if (bytes.length > HELD_FILE_LIMIT) {
    return { $file: 1, stored: { digest: sha256(bytes), size: bytes.length } };
  }
  const text = bytes.toString("utf8");
  const isText = !bytes.includes(0) && Buffer.from(text, "utf8").equals(bytes);
  return isText
    ? { $file: 1, encoding: "utf8", data: text }
    : { $file: 1, encoding: "base64", data: bytes.toString("base64") };
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface LoadedProject {
  /** The revision these were read from, when known. */
  readonly revision?: string;
  /** Every revision the repository holds, newest first, when the latest one was opened. */
  readonly history?: readonly string[];
  readonly files: ReadonlyMap<string, unknown>;
  /**
   * Documents that could not be read, and why. Left out rather than failing the project: one
   * damaged file should not take the whole project offline, and nobody can edit what nobody can read.
   */
  readonly unreadable: ReadonlyArray<{ path: string; reason: string }>;
}

/** What a source of project files can do beyond reading one whole. */
export interface LoadProjectOptions {
  /**
   * The SHA-256 of one file and the number of bytes it was taken over, worked out a piece at a
   * time, or undefined when the file is not there. A source that can do this (a directory on this
   * server's disk) is never asked to read a whole file past {@link HELD_FILE_LIMIT}. One that cannot
   * (a revision, whose bytes arrive from the version-control server in one answer) is read as
   * before, because the note such a file is held as is a note of its digest.
   */
  readonly digest?: (relativePath: string) => Promise<{ digest: string; size: number } | undefined>;
  /** Told, in one line, about each document that was left out for its size. */
  readonly log?: (line: string) => void;
}

/**
 * Read every project document among `entries`, and every file that only travels whole.
 *
 * Each entry says how big its file is, and that is asked before the file is: see
 * {@link DOCUMENT_BYTES_LIMIT} for a document and {@link HELD_FILE_LIMIT} for a whole file. Neither
 * is a refusal of the project. A document past its limit is reported beside the ones that do not
 * parse, and a whole file past its limit is held as it always was, as a note.
 */
export async function loadProjectFiles(
  entries: readonly ProjectFileEntry[],
  read: ProjectFileReader,
  options: LoadProjectOptions = {},
): Promise<LoadedProject> {
  const files = new Map<string, unknown>();
  const unreadable: Array<{ path: string; reason: string }> = [];
  const tooLarge = (path: string, size: number): void => {
    const reason =
      `it is ${size.toLocaleString("en-US")} bytes, and a project document is read up to ` +
      `${DOCUMENT_BYTES_LIMIT.toLocaleString("en-US")}`;
    unreadable.push({ path, reason });
    // The path is whatever an editor committed, and this line is printed where an operator reads.
    options.log?.(`authority: ${forLog(path)} was not read: ${reason}`);
  };
  for (const { path, size } of entries) {
    const whole = isWholeFilePath(path);
    if (!whole && !isProjectDocumentPath(path)) {
      continue;
    }
    if (whole) {
      if (size > HELD_FILE_LIMIT && options.digest !== undefined) {
        // Too large to hold, so all that is wanted of it is its digest, and that does not need the
        // file in memory.
        const hashed = await options.digest(path);
        if (hashed !== undefined) {
          files.set(path, { $file: 1, stored: hashed } satisfies HeldFile);
        }
        continue;
      }
      const content = await read(path);
      if (content !== undefined) {
        files.set(path, heldFileOf(typeof content === "string" ? Buffer.from(content, "utf8") : content));
      }
      continue;
    }
    if (size > DOCUMENT_BYTES_LIMIT) {
      tooLarge(path, size);
      continue;
    }
    const content = await read(path);
    if (content === undefined) {
      continue;
    }
    // Asked again of what arrived. The listing and the read are two questions, and what was
    // listed is only a promise about what will be parsed.
    const length = typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.length;
    if (length > DOCUMENT_BYTES_LIMIT) {
      tooLarge(path, length);
      continue;
    }
    const text = typeof content === "string" ? content : content.toString("utf8");
    try {
      files.set(path, parseProjectFile(path, text));
    } catch (error) {
      unreadable.push({ path, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { files, unreadable };
}

/**
 * The files of a checked-out project that the authority holds, each with the size the disk gives.
 *
 * Only those: a project is mostly its assets, which the authority neither reads nor holds, and
 * asking the disk about every one of a hundred thousand of them would be the slow part of opening a
 * project for no reason.
 */
export async function listHeldFiles(root: string): Promise<ProjectFileEntry[]> {
  const entries: ProjectFileEntry[] = [];
  for (const path of await listCheckedOutFiles(root)) {
    if (!isWholeFilePath(path) && !isProjectDocumentPath(path)) {
      continue;
    }
    try {
      entries.push({ path, size: (await stat(join(root, path))).size });
    } catch (error) {
      // Gone between the listing and the question, which a reader answers the same way.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  return entries;
}

/**
 * The SHA-256 of one checked-out file, read a piece at a time, with the number of bytes it was
 * taken over; undefined when there is no such file.
 *
 * `relativePath` is one {@link listHeldFiles} answered: a path the walk found, so one that is in
 * the directory and is not a link out of it.
 */
export async function digestCheckedOutFile(root: string, relativePath: string): Promise<{ digest: string; size: number } | undefined> {
  const hash = createHash("sha256");
  let size = 0;
  try {
    for await (const chunk of createReadStream(join(root, relativePath))) {
      const bytes = chunk as Buffer;
      hash.update(bytes);
      size += bytes.length;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  return { digest: hash.digest("hex"), size };
}

/** Every file under a checked-out project, project-relative with forward slashes, skipping `.lore`. */
export async function listCheckedOutFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === ".lore" || entry.name === ".nlstudio") {
        continue;
      }
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile()) {
        found.push(relative(root, path).split(sep).join("/"));
      }
    }
  };
  await walk(root);
  return found.sort();
}
