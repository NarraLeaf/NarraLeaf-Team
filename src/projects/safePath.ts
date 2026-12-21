/**
 * Which names a project may hold, whichever host wrote them and whichever host
 * is about to.
 *
 * A path reaches this server from another machine: inside a package somebody
 * uploaded, or in an edit a client stated. It is then written into a directory
 * on this one, and the two machines need not agree about what a name is. A host
 * that folds case holds `.LORE` and `.lore` as one entry. Windows drops the dots
 * and spaces a name ends in, reaches a file by an eight-character short name
 * nobody chose, and reads `a:b` as a second stream of a file called `a`. Each of
 * those is a spelling that passes a rule written for the name it is not, and
 * then lands on the name it is. On an NTFS volume `LORE~1/x` and
 * `.lore::$INDEX_ALLOCATION/x` were both measured to be written inside `.lore`.
 *
 * So there is one rule, and it is the strictest host's, applied on every host.
 * A package made on a Mac is imported on a server running Windows, and a project
 * that holds a name only some machines can write is a project its own team
 * cannot all check out. Refusing such a name here costs an honest project
 * nothing it could have kept.
 *
 * Two things are offered, and they answer different questions:
 *
 *  - {@link foldName} is for **comparing**. A rule that says "never `.lore`"
 *    compares the folded name, so every spelling a host would resolve to `.lore`
 *    is the same name to the rule as well.
 *  - {@link unsafeNameReason} and {@link checkProjectPath} are for **refusing**.
 *    Some names are not another spelling of anything; they are not names at all
 *    on some host, and no rule about which names are wanted can be written over
 *    them.
 *
 * Nothing here knows about packages, edits, or the file system. It is given
 * text and answers about text, which is what lets every door a path comes in by
 * hold the same rule.
 */
import { forLog } from "../identity/audit.js";

/**
 * A name as a host that folds names would compare it.
 *
 * Case is folded through upper case and back, because the letters hosts
 * disagree about fold in different directions: the long s (U+017F) becomes `s`
 * only by way of `S`, and the Kelvin sign (U+212A) becomes `k` only on the way
 * down. NTFS was measured to fold neither, and Unicode's own case folding,
 * which is what a Mac's case-insensitive volume compares by, folds both.
 * Matching the stricter of the two costs a project nothing, since this is only
 * ever used to ask whether two names would collide.
 *
 * The dots and spaces a name ends in are dropped, as Windows drops them before
 * it looks a name up. And the result is composed (NFC), because a Mac holds a
 * letter with an accent and the same letter followed by a combining accent as
 * one file.
 */
export function foldName(name: string): string {
  return name.toUpperCase().toLowerCase().replace(/[. ]+$/, "").normalize("NFC");
}

/**
 * The names Windows reserves for devices, compared against a folded base name.
 *
 * `NUL`, `nul.txt` and `NUL.tar.gz` are all the null device: what is compared is
 * the name up to its first dot. Opening one does not make a file, and writing a
 * project's bytes into a serial port is not a refusal. `COM0`, `LPT0` and the
 * superscript digits are reserved by current versions of Windows as well.
 */
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])$/;

/**
 * Why `name` cannot be one name of a path in a project, or undefined when it
 * can.
 *
 * `name` is a single segment, already split out of its path. The answer is the
 * end of a sentence about the name ("has a colon in it"), for
 * {@link checkProjectPath} or a caller to put a subject in front of.
 */
export function unsafeNameReason(name: string): string | undefined {
  if (name.includes(":")) {
    // On NTFS everything after the colon names a stream of the file before it,
    // and `::$INDEX_ALLOCATION` after a directory's name is the directory.
    return "has a colon in it";
  }
  if (/\p{Cc}/u.test(name)) {
    // No host needs one in a name, Windows refuses all of the first thirty-two,
    // and a name is printed: to an operator's terminal, into a log.
    return "has a control character in it";
  }
  if (name.includes("\\")) {
    // One name here and two on Windows, where it separates them.
    return "has a backslash in it";
  }
  if (/[. ]$/.test(name)) {
    return "ends in a dot or a space";
  }
  if (/~\d/.test(name)) {
    // `LORE~1` is `.lore` wherever short names are kept, and which names have
    // one is a property of the volume rather than of the name. So the shape is
    // refused, anywhere in a name, rather than looked up.
    return "has the shape of a Windows short name (a tilde and then a digit)";
  }
  if (DEVICE.test(foldName(name.split(".")[0] ?? ""))) {
    return "is the name of a device on Windows";
  }
  return undefined;
}

/** A project-relative path that may be written, as its names; or why it may not. */
export type ProjectPathCheck =
  | { readonly ok: true; readonly names: readonly string[] }
  /**
   * `outside`: not a relative path that stays inside the project. `name`: it stays inside, and one
   * of its names is refused by {@link unsafeNameReason}. `reason` is a clause that reads after
   * "because", with the name it is about escaped for a log.
   */
  | { readonly ok: false; readonly kind: "outside" | "name"; readonly reason: string };

/**
 * Check a project-relative path: forward slashes, no name that is empty or
 * climbs, and no name {@link unsafeNameReason} refuses.
 *
 * It does not resolve anything and does not touch a disk. A caller that goes on
 * to write still checks where the path lands; this says only that the text is a
 * path every host reads the same way.
 */
export function checkProjectPath(path: string): ProjectPathCheck {
  if (path.trim() === "" || path.startsWith("/")) {
    return { ok: false, kind: "outside", reason: "it is not a path inside the project" };
  }
  const names = path.split("/");
  if (names.some((name) => name === "" || name === "." || name === "..")) {
    return { ok: false, kind: "outside", reason: "it is not a path inside the project" };
  }
  for (const name of names) {
    const reason = unsafeNameReason(name);
    if (reason !== undefined) {
      return { ok: false, kind: "name", reason: `the name ${forLog(name)} ${reason}` };
    }
  }
  return { ok: true, names };
}
