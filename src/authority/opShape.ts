/**
 * What an edit has to look like before Studio's kernel is handed it.
 *
 * The kernel (studio-kernel/vendor/, generated from Studio's own code and never
 * edited here) applies an operation the way the editor that made it would: it
 * trusts the ids in it, because inside one Studio they were minted a moment ago
 * by the same program. Here they arrive from a socket. So the things the kernel
 * does not ask of an operation are asked first, in one place, by the two paths
 * that reach it: an intent as it arrives (src/team/methods/doc.ts) and an effect
 * read back out of the log (./projectAuthority.ts), which may have been written
 * by a build that asked less.
 *
 * Nothing here knows what an operation means. Each check is about the shape of
 * the JSON and would hold for a verb this build has never heard of, which is
 * what lets Studio add one without this file changing.
 */
import { DOC_INTENT_LIMIT } from "../team/protocol.js";

/**
 * The names that reach an object's prototype rather than a record of its own.
 *
 * The kernel looks records up by the id an operation names -
 * `document.scenes[op.sceneId]` - and writes to what it finds. On a plain
 * object the name `__proto__` finds `Object.prototype` itself, so an edit to
 * "the scene called `__proto__`" is an edit to every object in this process,
 * and one that is then stored, replayed at the next start and sent to every
 * Studio following the project. `constructor` and `prototype` are the other two
 * rungs of the same ladder: no record is called either, and a key of that name
 * is only ever a way from a value to the thing all values share.
 */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** The one of them that is dangerous as a value too: an id is a string, and this one is a lookup. */
const PROTOTYPE_ID = "__proto__";

/**
 * The first reserved name anywhere inside these values, or undefined.
 *
 * `__proto__` as an object's key or as any string, however deep; `constructor`
 * and `prototype` as a key. A string is checked whole and not searched, so a
 * line of dialogue that mentions one of them is a line of dialogue.
 *
 * Walked with a list rather than by recursion: what arrives is bounded in bytes
 * (DOC_INTENT_LIMIT) and not in depth, and a few kilobytes of nested brackets
 * would otherwise be a stack overflow thrown from inside a check.
 */
export function reservedNameIn(...values: readonly unknown[]): string | undefined {
  const pending: unknown[] = [...values];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (value === PROTOTYPE_ID) {
        return value;
      }
      continue;
    }
    if (typeof value !== "object" || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        pending.push(item);
      }
      continue;
    }
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_KEYS.has(key)) {
        return key;
      }
      pending.push((value as Record<string, unknown>)[key]);
    }
  }
  return undefined;
}

/**
 * What one id costs an edit that is nothing but a list of them: a UUID, which
 * is what Studio mints, with its quotes and its comma.
 */
const UUID_ENTRY_BYTES = 36 + 2 + 1;

/**
 * The most ids one edit may name, across every list in it.
 *
 * As many as an edit made only of Studio's own ids could hold and still be an
 * edit (DOC_INTENT_LIMIT): about two and a half thousand. So no selection an
 * author makes is refused by this that the size limit would have let through,
 * and what it takes away is the other thing the same bytes could carry - five
 * times as many ids of a few characters each, which nobody's editor mints.
 *
 * It matters because the kernel's work on a list is not linear in it: moving a
 * row walks the row's whole subtree, twice, for every id listed, and that walk
 * is itself quadratic in the subtree. The count is the only factor of that an
 * edit states outright.
 */
export const OP_IDS_LIMIT = Math.floor(DOC_INTENT_LIMIT / UUID_ENTRY_BYTES);

/** A key that holds a list of ids: `ids`, or anything ending in `Ids` (`blockIds`, `sceneIds`, `childrenIds`). */
const ID_LIST_KEY = /(?:^ids|Ids)$/;

/** Why the id lists of an edit are not ones an editor would send. */
export type IdListFault =
  /** One list names the same id twice. */
  | { readonly kind: "repeated" }
  /** The lists together name more ids than {@link OP_IDS_LIMIT}. */
  | { readonly kind: "too-many"; readonly count: number };

/**
 * What is wrong with the id lists anywhere inside an operation, or undefined.
 *
 * A list of ids is a selection, and a selection is a set: the same row twice in
 * one list is not something an editor produces, and to the kernel it is the
 * whole of that row's work done again. Each list is checked on its own - one
 * row may sit in two lists that mean different things - and the count is of
 * all of them together, so that splitting one long list into many short ones
 * changes nothing.
 */
export function idListFaultIn(...values: readonly unknown[]): IdListFault | undefined {
  const pending: unknown[] = [...values];
  let count = 0;
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== "object" || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        pending.push(item);
      }
      continue;
    }
    for (const key of Object.keys(value)) {
      const held = (value as Record<string, unknown>)[key];
      if (ID_LIST_KEY.test(key) && Array.isArray(held)) {
        const seen = new Set<string>();
        for (const id of held) {
          if (typeof id !== "string") {
            continue;
          }
          if (seen.has(id)) {
            return { kind: "repeated" };
          }
          seen.add(id);
        }
        count += seen.size;
        if (count > OP_IDS_LIMIT) {
          return { kind: "too-many", count };
        }
      }
      pending.push(held);
    }
  }
  return undefined;
}

/**
 * One sentence for a fault in an edit's id lists, the same wherever it is
 * refused. Nothing out of the edit is quoted in it: the key and the id are
 * whatever the sender wrote.
 */
export function describeIdListFault(fault: IdListFault): string {
  return fault.kind === "repeated"
    ? "an edit names an id once in a list, and one of its lists names an id twice"
    : `an edit names at most ${OP_IDS_LIMIT} ids`;
}

/**
 * Why an edit must not be handed to the kernel, as one sentence, or undefined
 * for one that may be.
 *
 * Every check above, in one call, for the two places that stand in front of
 * the kernel: an intent as it arrives is refused with this sentence, and an
 * effect read back out of the log is skipped with it in the log line. One
 * function so that the two cannot come to ask different things.
 */
export function unfitForKernel(document: unknown, op: unknown, derived?: unknown): string | undefined {
  const reserved = reservedNameIn(document, op, derived);
  if (reserved !== undefined) {
    return `an edit may not name ${reserved}`;
  }
  const fault = idListFaultIn(op, derived);
  return fault === undefined ? undefined : describeIdListFault(fault);
}

/**
 * Take the legacy `__proto__` accessor off `Object.prototype`, for this process.
 *
 * The second fence behind {@link reservedNameIn}. With the accessor gone,
 * `record["__proto__"]` on a plain object is a lookup of a property nobody has,
 * and answers undefined like any other id that names nothing - so a key that
 * slipped past the check above still cannot reach the prototype. It is what
 * `node --disable-proto=delete` does, done here so that it does not depend on
 * how the process was started.
 *
 * Nothing in this program, the kernel or what it depends on reads or assigns
 * `.__proto__`; `Object.getPrototypeOf` and a `__proto__:` line in an object
 * literal are both untouched by this. Idempotent.
 */
export function removePrototypeAccessor(): void {
  delete (Object.prototype as { __proto__?: unknown }).__proto__;
}
