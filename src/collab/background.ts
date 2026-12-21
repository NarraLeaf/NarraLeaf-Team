/**
 * Work this directory starts and does not wait for, and where it says that it went wrong.
 *
 * A notification is pushed to a browser, a webhook is posted and tried again: none of it may hold
 * up the call that caused it, so each is a promise nobody awaits. A promise nobody awaits that
 * rejects is an unhandled rejection, and Node ends the process for one — so a database closed
 * under a retry, or anything else nobody planned for, would take the server down from a place
 * with no caller to tell. Every such promise goes through {@link detached}, which is the catch
 * it would otherwise lack, and what it catches is written to the log rather than dropped: a
 * failure nobody hears about is how a server stops delivering for a week.
 *
 * The line names what failed and the error's own message, with control characters escaped as the
 * audit log escapes them. It does not carry an address: a webhook's address and a push endpoint
 * are both secrets of whoever registered them.
 */
import { forLog } from "../identity/audit.js";

type Sink = (line: string) => void;

let sink: Sink | undefined;

/** For tests, and for a host that has a log of its own: where the lines go. Undefined puts stderr back. */
export function setBackgroundLog(next: Sink | undefined): void {
  sink = next;
}

/** Say one thing in the log. */
export function logBackground(what: string, error?: unknown): void {
  const detail = error === undefined ? "" : `: ${forLog(error instanceof Error ? error.message : String(error)).slice(0, 300)}`;
  (sink ?? console.warn)(`nlteam: ${what}${detail}`);
}

/** Let work run without waiting for it. If it fails, that is logged, and nothing else happens. */
export function detached(work: Promise<unknown>, what: string): void {
  work.catch((error: unknown) => {
    logBackground(`${what} failed`, error);
  });
}
