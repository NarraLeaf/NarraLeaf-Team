/**
 * What the path of a file must look like before this server holds a file there.
 *
 * A whole file reaches a project by its path (`put-file`), the path is whatever
 * the sender wrote, and it ends as a file in a working copy on this server's
 * disk and in every clone of the repository. The kernel asks whether a path is
 * one a team project shares. Up to kernel 4 it asked that of the letters as
 * written; from 5 it asks much of what is here itself. What is here is asked
 * first whichever kernel is bundled, and answers in a sentence that does not
 * quote the path. A disk does not read the letters as written: on Windows and
 * on a Mac `.GIT` is `.git` and
 * `Editor/ui/uidoc.json` is the interface document, Windows also drops the dots
 * and spaces a name ends in, will not make a file called `NUL` or `COM1.txt`,
 * and reads `a:b` as a stream of `a`. A path of that kind either lands on
 * something the kernel meant to keep it off, or cannot be written at all - and
 * a version that cannot be written is every later version of the project
 * failing with it.
 *
 * So the questions here are asked of the path as the least forgiving disk this
 * project will ever be checked out on reads it, wherever this server happens to
 * run: a project made on Linux is opened on Windows the day somebody joins.
 *
 * Nothing answered from here quotes the path. It is the sender's text, and it
 * goes back to them in a refusal and into this server's log.
 */
import { posix } from "node:path";

import { isProjectDocumentPath, isTeamFilePath, projectAreaOf } from "../../studio-kernel/vendor/kernel.js";

/**
 * A name as a disk that ignores case and drops trailing dots and spaces reads
 * it. Two names that fold alike are one file on such a disk.
 */
export function foldSegment(segment: string): string {
  return segment.replace(/[. ]+$/u, "").toLowerCase();
}

/** A path with each of its parts folded: see {@link foldSegment}. */
function foldPath(path: string): string {
  return path.split("/").map(foldSegment).join("/");
}

/**
 * The names the kernel leaves out of a project wherever they turn up
 * (`EXCLUDED_NAMES` in its working-set rules), folded.
 *
 * Written out because the kernel does not export its list. tests/filePath.test.ts
 * reads the list out of the vendored bundle and fails when a name is there and
 * not here.
 */
const EXCLUDED = new Set([".lore", ".nlstudio", ".git", ".ds_store", "thumbs.db", "node_modules"]);

/**
 * What Windows keeps for devices. A file may not be called one of these, alone
 * or before an extension (`NUL`, `nul.txt`, `COM1.tar.gz`): opening it opens the
 * device. The superscript digits are in Microsoft's list beside the plain ones.
 */
const DEVICE = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/u;

// A control character in a name is the point of this one.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/u;

/**
 * Why no file may be made at a path, as one sentence, or undefined for a path
 * one may be made at. Asked of the names in the path, one at a time; holds for
 * a document and a whole file alike.
 */
export function fileNameFault(path: unknown): string | undefined {
  if (typeof path !== "string" || path.length === 0) {
    return "a file is addressed by its path in the project";
  }
  if (path.includes("\\")) {
    return "a file's path is written with forward slashes";
  }
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      return "a file's path starts at the project and has no empty, . or .. part";
    }
    if (CONTROL.test(segment) || segment.includes(":")) {
      return "a file's name holds no colon and no control character";
    }
    // The parts of a path become the keys of whatever lists a project's files as a tree, and
    // this one key is the prototype of the object it is set on. No project has a use for it.
    if (segment === "__proto__") {
      return "no file or folder of a project is named __proto__";
    }
    if (/[. ]$/u.test(segment)) {
      return "a file's name does not end in a dot or a space";
    }
    if (EXCLUDED.has(foldSegment(segment))) {
      return "that path names something a project does not hold (.lore, .git, .nlstudio, node_modules and the like), in whatever case it is written";
    }
    if (DEVICE.test(foldSegment(segment.split(".")[0] ?? ""))) {
      return "a file is not named for a device (CON, PRN, AUX, NUL, COM1 to COM9, LPT1 to LPT9), with or without an extension";
    }
  }
  return undefined;
}

/**
 * Why a whole file may not be put at a path that is, but for its capitals, a
 * path the kernel treats differently - or undefined.
 *
 * Three of the kernel's rules decide what a `put-file` may do: a path it does
 * not share as a file is refused, a path that is a document is parsed before it
 * is held, and the first folders of a path say which area of the project it is
 * in, which is what an editor kept to some areas is held to. Written with a
 * capital somewhere, a path slipped all three under a kernel that read the
 * letters, and is still, on a disk that ignores case, the file they were about.
 *
 * A kernel from 5 on reads the area without regard to case and refuses a
 * spelling it would handle another way than the plain one - an asset's bytes
 * under `Assets/content`. That refusal is asked for here as well, so it is
 * answered as the others are and not as an edit the kernel threw at.
 */
export function fileAliasFault(path: string): string | undefined {
  const folded = path.toLowerCase();
  if (folded === path) {
    return undefined;
  }
  let shared: boolean;
  try {
    shared = isTeamFilePath(folded);
  } catch {
    shared = false;
  }
  if (!shared) {
    return "that path differs only in case from one a team project does not share as a file";
  }
  if (isProjectDocumentPath(folded) && !isProjectDocumentPath(path)) {
    return "that path differs only in case from a document's, and a document is put at its own path";
  }
  let sharedAsWritten: boolean;
  try {
    sharedAsWritten = isTeamFilePath(path);
  } catch {
    sharedAsWritten = false;
  }
  if (!sharedAsWritten) {
    return "that path differs only in case from one the project keeps for something else, and a file is put at the path as the project spells it";
  }
  if (projectAreaOf(folded) !== projectAreaOf(path)) {
    return "that path differs only in case from one in another area of the project";
  }
  return undefined;
}

/**
 * A path as a disk that folds names tells two of them apart: folded, and with
 * each letter composed, because `é` written as one character and as `e` with
 * an accent after it are one name on macOS.
 */
function foldSpelling(path: string): string {
  return foldPath(path.normalize("NFC"));
}

/**
 * Why a file may not be put at a path given the files a project already holds:
 * it is another spelling of one of them, or it would be a file where there is a
 * folder, or under what is a file. Or undefined.
 *
 * Another spelling - `Scripts/Intro.ts` beside `scripts/intro.ts` - is two
 * files here and one on every disk that folds names, which is every Studio on
 * Windows or macOS following the project. The second put lands on the first
 * file there; a Studio that then finds one file where it was told of two sends
 * the difference back as deletions, and the file is gone for everybody. The
 * file as the project spells it is still written and removed, and so is
 * either file of a project that already held both before this was asked.
 *
 * The other two are a version that cannot be written - the working copy has
 * the other thing there - and so the last version the project ever saves.
 * All three are compared folded, because the working copy may be on a disk
 * that folds, and no sentence repeats the path.
 */
export function fileCollisionFault(path: string, held: Iterable<string>): string | undefined {
  const mine = foldPath(path);
  const spelt = foldSpelling(path);
  let asWritten = false;
  let respelt = false;
  for (const other of held) {
    if (other === path) {
      asWritten = true;
      continue;
    }
    if (foldSpelling(other) === spelt) {
      respelt = true;
      continue;
    }
    const theirs = foldPath(other);
    if (theirs.startsWith(`${mine}/`)) {
      return "that path is a folder of this project: there are files under it";
    }
    if (mine.startsWith(`${theirs}/`)) {
      return "that path is under a file of this project, which is not a folder";
    }
  }
  if (respelt && !asWritten) {
    return "that path is another spelling of a file this project already has, and a disk that ignores case keeps one file for the two: put the file at the path as the project spells it";
  }
  return undefined;
}

/** Where a repository and Studio keep their own state, beside the project's files. */
const REPOSITORY_STATE = new Set([".lore", ".git", ".nlstudio"]);

/**
 * Whether a project-relative path lands in what a repository keeps for itself:
 * the first folder it resolves into is `.lore`, `.git` or `.nlstudio`.
 *
 * Asked of where the path lands rather than how it is spelt - through `.` and
 * `..`, either slash, any case, the dots and spaces a name ends in, and what
 * follows a colon, which on NTFS names a stream of the same folder. This is the
 * last question before bytes are written, so it trusts nothing asked earlier.
 */
export function reachesRepositoryState(path: string): boolean {
  const first = posix
    .normalize(path.replaceAll("\\", "/"))
    .split("/")
    .find((segment) => segment !== "" && segment !== ".");
  return first !== undefined && REPOSITORY_STATE.has(foldSegment(first.split(":")[0] ?? ""));
}
