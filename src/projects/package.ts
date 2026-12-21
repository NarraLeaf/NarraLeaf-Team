/**
 * Reading a Studio project package (`.nlspkg`), the file a project becomes a
 * team project from.
 *
 * A team project is made on this server rather than uploaded from a project's
 * window: its author exports the project from Studio as a package and uploads
 * that here. This module reads the package where the upload left it on disk and
 * says which bytes of it are which file. It never holds the files themselves -
 * a project is mostly its assets, hundreds of megabytes in a real game - only
 * the index, which is names and sizes.
 *
 * The layout is Studio's (`src/shared/utils/projectPackage.ts` in Studio), and
 * only its current version is read:
 *
 *     [0, 8)                 magic, ending in the format version
 *     [8, 8 + bodyLength)    every file's bytes, back to back, in index order
 *     [.., length - 4)       the MessagePack index
 *     [length - 4, length)   uint32 LE: how long that index is
 *
 * A version 1 package, which put the whole project inside one MessagePack value,
 * is refused with the remedy rather than read: exporting again from any current
 * Studio writes version 2.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pipeline } from "node:stream/promises";

import { forLog } from "../identity/audit.js";
import { decodeMsgpack, MsgpackBudgetError, MsgpackError } from "./msgpack.js";
import { checkProjectPath, foldName } from "./safePath.js";

export const PROJECT_PACKAGE_EXTENSION = ".nlspkg";
const PROJECT_PACKAGE_FORMAT = "narraleaf-studio.project-package";
const CURRENT_VERSION = 2;
const LEGACY_VERSION = 1;
const MAGIC_PREFIX = Buffer.from([0x4e, 0x4c, 0x53, 0x50, 0x4b, 0x47, 0x00]);
const BODY_OFFSET = 8;
const INDEX_LENGTH_SIZE = 4;
/** An index is names and sizes; one larger than this is not a project's. */
const INDEX_LIMIT = 64 * 1024 * 1024;

/**
 * The most files one package may name.
 *
 * {@link INDEX_LIMIT} does not say this. An entry with a one-letter path is
 * fourteen bytes, so sixty-four mebibytes of index is room for 4.8 million
 * entries, and every one of them becomes objects in this process before a
 * single byte of a file is looked at.
 *
 * Two hundred thousand, which is the number of entries this server's own reader
 * will walk in one revision (`TREE_ENTRY_LIMIT` in ./read.ts, directories
 * counted). A package past it could only become a project whose every count
 * reads as unknown, so nothing honest is refused here that would have worked
 * afterwards. A real project is far below it either way: a file per asset and a
 * few hundred documents, where a long, fully voiced game has tens of thousands
 * of assets.
 */
export const PACKAGE_FILE_LIMIT = 200_000;

/**
 * How many MessagePack values an index is decoded to (see ./msgpack.ts for why
 * a reader is told).
 *
 * Worked out from what Studio writes rather than from what a host can spare.
 * A file's entry is a map of a path and a size: the map, two names and two
 * values, five in all. A directory is one string in a list. Around them is an
 * envelope of seven fields, fifteen values with their names and the map that
 * holds everything (the two lists are two of the seven); sixty-four leaves room
 * for a Studio that adds some. So an index at {@link PACKAGE_FILE_LIMIT}, with
 * as many directories as files, holds:
 *
 *     200,000 x 5  +  200,000  +  64  =  1,200,064
 *
 * The budget is for the whole index and not for each entry, so an entry that
 * grows a third field in a later Studio is still read in every package that is
 * not already most of the way to the file limit.
 *
 * What it bounds: at the 190 bytes of heap an empty map was measured to cost, an
 * index written to spend all of it is about 220 MiB and under a fifth of a
 * second, three or four times what the largest honest package costs. Unbounded,
 * the 64 MiB an index may weigh asked for 12 GiB, and a process that runs out
 * of heap is not refusing anything: it is gone, with every session it held.
 */
const INDEX_VALUE_BUDGET = PACKAGE_FILE_LIMIT * 5 + PACKAGE_FILE_LIMIT + 64;

/** Said of a package whose index names, or is built to look as if it names, too much. */
const TOO_MANY_FILES =
  `that package holds more files than this server takes (the most is ${PACKAGE_FILE_LIMIT.toLocaleString("en-US")})`;

/** A package that cannot become a project, with the sentence a person reads. */
export class ProjectPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectPackageError";
  }
}

/** One file of a package: where it goes in the project, and which bytes of the package are it. */
export interface PackageFile {
  readonly path: string;
  readonly offset: number;
  readonly size: number;
}

export interface ProjectPackage {
  /** What the project was called in Studio when it was exported. */
  readonly projectName: string;
  /** The project's identifier in Studio, when the package carries one. */
  readonly projectIdentifier?: string;
  /** The files to put in the project, in package order, with what the project never carries left out. */
  readonly files: readonly PackageFile[];
  /** Files the package carried that a team project does not take (see {@link isLeftOut}). */
  readonly leftOut: number;
}

/**
 * Read the index of the package at `path` and check it hard enough that the
 * offsets taken from it can be trusted.
 */
export async function readProjectPackage(path: string): Promise<ProjectPackage> {
  const handle = await open(path, "r");
  try {
    const { size: length } = await handle.stat();
    if (length < BODY_OFFSET + INDEX_LENGTH_SIZE) {
      throw new ProjectPackageError("that file is not a NarraLeaf Studio project package");
    }
    const head = Buffer.alloc(BODY_OFFSET);
    await handle.read(head, 0, BODY_OFFSET, 0);
    if (!head.subarray(0, MAGIC_PREFIX.length).equals(MAGIC_PREFIX)) {
      throw new ProjectPackageError("that file is not a NarraLeaf Studio project package");
    }
    const version = head[MAGIC_PREFIX.length];
    if (version === LEGACY_VERSION) {
      throw new ProjectPackageError("that package was exported by an older NarraLeaf Studio; export the project again and upload the new package");
    }
    if (version !== CURRENT_VERSION) {
      throw new ProjectPackageError("that package was exported by a newer NarraLeaf Studio than this server reads");
    }

    const trailer = Buffer.alloc(INDEX_LENGTH_SIZE);
    await handle.read(trailer, 0, INDEX_LENGTH_SIZE, length - INDEX_LENGTH_SIZE);
    const indexLength = trailer.readUInt32LE(0);
    const bodyLength = length - BODY_OFFSET - INDEX_LENGTH_SIZE - indexLength;
    if (indexLength === 0 || indexLength > INDEX_LIMIT || bodyLength < 0) {
      throw new ProjectPackageError("that package is damaged or incomplete");
    }
    const indexBytes = Buffer.alloc(indexLength);
    await handle.read(indexBytes, 0, indexLength, length - INDEX_LENGTH_SIZE - indexLength);
    let index: unknown;
    try {
      index = decodeMsgpack(indexBytes, INDEX_VALUE_BUDGET);
    } catch (error) {
      // Too much is not the same as damaged, and exporting again does not cure it.
      if (error instanceof MsgpackBudgetError) throw new ProjectPackageError(TOO_MANY_FILES);
      if (error instanceof MsgpackError) throw new ProjectPackageError("that package is damaged or incomplete");
      throw error;
    }
    return describe(index, bodyLength);
  } finally {
    await handle.close();
  }
}

function describe(index: unknown, bodyLength: number): ProjectPackage {
  const read = typeof index === "object" && index !== null ? (index as Record<string, unknown>) : undefined;
  if (read === undefined || read["format"] !== PROJECT_PACKAGE_FORMAT || read["version"] !== CURRENT_VERSION) {
    throw new ProjectPackageError("that file is not a NarraLeaf Studio project package");
  }
  const entries = read["files"];
  if (!Array.isArray(entries)) {
    throw new ProjectPackageError("that package is damaged or incomplete");
  }
  // Before the loop, which makes a record and a set entry for every one of them.
  if (entries.length > PACKAGE_FILE_LIMIT) {
    throw new ProjectPackageError(TOO_MANY_FILES);
  }

  let offset = BODY_OFFSET;
  let claimed = 0;
  let leftOut = 0;
  const seen = new Set<string>();
  const files: PackageFile[] = [];
  for (const entry of entries) {
    const file = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : undefined;
    const rawPath = file?.["path"];
    const size = file?.["size"];
    if (typeof rawPath !== "string" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      throw new ProjectPackageError("that package is damaged or incomplete");
    }
    const path = packagePath(rawPath);
    const located = { path, offset, size };
    offset += size;
    claimed += size;
    if (isLeftOut(path)) {
      leftOut += 1;
      continue;
    }
    // Two entries for one file would be two writes to one path, the second silently winning. Compared
    // folded, because which spellings are one file is decided by the host this is written on.
    const key = path.split("/").map(foldName).join("/");
    if (seen.has(key)) {
      throw new ProjectPackageError(`that package names ${path} twice`);
    }
    seen.add(key);
    files.push(located);
  }
  // An entry cannot be both a file and the directory of another file.
  // Check after collecting the paths so the index order does not matter.
  let previous: string | undefined;
  for (const path of Array.from(seen, (file) => `${file}/`).sort()) {
    if (previous && path.startsWith(previous)) throw new ProjectPackageError(`a file blocks the package path ${path.slice(0, -1)}`);
    previous = path;
  }
  // Equality, not "fits": sizes that do not add up to exactly the body are a truncated or altered
  // package, and every entry after the first wrong size would be read from the wrong place.
  if (claimed !== bodyLength) {
    throw new ProjectPackageError("that package is damaged or incomplete");
  }
  if (!files.some((file) => !file.path.includes("/") && file.path.toLowerCase().endsWith(".nlproj"))) {
    throw new ProjectPackageError("that package holds no NarraLeaf project (there is no .nlproj file at its top)");
  }

  const name = read["projectName"];
  const identifier = read["projectIdentifier"];
  return {
    projectName: typeof name === "string" && name.trim() !== "" ? name : "Imported project",
    ...(typeof identifier === "string" && identifier.trim() !== "" ? { projectIdentifier: identifier } : {}),
    files,
    leftOut,
  };
}

/**
 * A path inside the project, or a refusal.
 *
 * The same rule Studio's importer holds: relative, forward slashes, and no
 * segment that is empty or climbs. A package is a file somebody uploaded, so a
 * path in it is checked here rather than trusted - the working copy checks
 * again before it writes.
 *
 * And one rule more than Studio's, which is ./safePath.ts: no name that is a
 * different name, or no name at all, on some host a project is written on.
 * `LORE~1/x` is inside `.lore` on Windows and is not `.lore` to anything that
 * compares text, so it cannot be left out by {@link isLeftOut} the way `.lore/x`
 * is; it is refused, with the name and the reason. Held on every host, because
 * the host a package was made on is not the one it is imported on.
 */
export function packagePath(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  if (normalized.includes("\0") || /^[a-zA-Z]:\//.test(normalized)) {
    throw new ProjectPackageError(`that package names a file outside the project: ${value}`);
  }
  const checked = checkProjectPath(normalized);
  if (!checked.ok) {
    throw new ProjectPackageError(
      checked.kind === "outside"
        ? `that package names a file outside the project: ${value}`
        : `that package names a file this server does not take, because ${checked.reason}: ${forLog(value)}`,
    );
  }
  return checked.names.join("/");
}

/**
 * What a team project never takes from a package, whatever the package says.
 *
 * Studio already leaves these out when it exports (its
 * `shouldExcludeProjectPackagePath`); the rule is held here as well because the
 * package is an uploaded file. `.lore` above all: a team project's repository is
 * this server's, made fresh, and a repository's own store files written into it
 * would be written into the working copy's.
 *
 * Every name is compared folded (see `foldName` in ./safePath.ts): `.LORE` and
 * `.lore.` are `.lore` to a host that folds case or drops the dots a name ends
 * in, so they are `.lore` here.
 */
export function isLeftOut(path: string): boolean {
  const segments = path.split("/").map(foldName);
  const fileName = segments.at(-1) ?? "";
  if (fileName === ".ds_store" || fileName === "thumbs.db" || fileName.endsWith(PROJECT_PACKAGE_EXTENSION)) return true;
  if (segments[0] === ".lore" || segments[0] === ".git" || segments[0] === ".nlstudio" || segments[0] === "dist") return true;
  if (segments.includes("node_modules")) return true;
  if (segments[0] === "scripts" && segments[1] === ".narraleaf") return true;
  if (segments[0] === "editor" && segments[1] === "cache") return true;
  if (segments[0] === "editor" && segments[1] === "assets" && segments[2] === "remote") return true;
  return false;
}

/**
 * Copy each file of the package at `source` to where `place` says it goes, a stream at a time, and
 * answer the project paths written. Nothing is held whole: a file is read from its span of the
 * package straight into its place.
 */
export async function copyPackageFiles(
  source: string,
  files: readonly PackageFile[],
  place: (relativePath: string) => string,
): Promise<string[]> {
  const written: string[] = [];
  for (const file of files) {
    const target = place(file.path);
    await mkdir(dirname(target), { recursive: true });
    if (file.size === 0) {
      await writeFile(target, "");
    } else {
      await pipeline(createReadStream(source, { start: file.offset, end: file.offset + file.size - 1 }), createWriteStream(target));
    }
    written.push(file.path);
  }
  return written;
}
