/**
 * Reading what a request asks for without trusting it to be well formed.
 *
 * A request target is whatever a client put on its request line. Node's parser
 * hands it over as it arrived, and `new URL` and `decodeURIComponent` both throw
 * on input they cannot read: `//[` is a target llhttp accepts and the URL parser
 * refuses, and `%zz` is a path segment that is not an escape. Both used to be
 * read in the listener's own callback, where a throw has nobody to catch it, so
 * one request from anybody on the network ended the process. Everything that
 * turns a request line into a path or a name goes through here instead, and an
 * unreadable one is an answer (400) rather than an exception.
 */
import type { IncomingMessage } from "node:http";

/**
 * The path a request names, or undefined when its target cannot be read as one.
 *
 * Taken apart with the URL parser rather than compared as a string, so a query
 * string or an escaped separator cannot make one route look like another.
 */
export function pathOf(request: IncomingMessage): string | undefined {
  try {
    return new URL(request.url ?? "/", "http://team.invalid").pathname;
  } catch {
    return undefined;
  }
}

/** One escaped path segment as its text, or undefined when it is not a valid escape. */
export function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** The answer to a request whose target could not be read. */
export const UNREADABLE_TARGET = "that request names an address this server cannot read";
