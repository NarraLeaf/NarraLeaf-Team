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
