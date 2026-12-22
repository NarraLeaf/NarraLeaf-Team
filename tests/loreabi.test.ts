// The layout Team hands the version control library its arguments in.
//
// A struct declared one field short of the header is not an error anywhere. The
// library reads every later field at the wrong offset, finds something
// plausible there, and does something other than what it was asked. This is the
// table that went out of step once: lorelib 0.8.6 put `working_directory`
// behind the repository path, and Team went on writing 0.8.5's layout, so no
// `identity`, `offline` or `cache` it passed ever arrived.
//
// So the expectation is written out from upstream's header rather than derived
// from the table it checks, and it names the version it was read from.
import koffi from "koffi";
import { describe, expect, it } from "vitest";

import { LORE_STRUCTS } from "../src/lore/abi.js";
import { LORELIB_VERSION } from "../src/lore/pin.js";

/** The release whose `lore-capi/lore.h` the table below was read from. */
const HEADER_VERSION = "0.8.6";

/** `lore_global_args_t`, in order: the field, its type, and the byte it starts at. */
const GLOBAL_ARGS: ReadonlyArray<readonly [field: string, type: string, offset: number]> = [
  ["repositoryPath", "LoreString", 0],
  ["workingDirectory", "LoreString", 16],
  ["correlationId", "LoreString", 32],
  ["identity", "LoreString", 48],
  ["force", "uint8_t", 64],
  ["offline", "uint8_t", 65],
  ["local", "uint8_t", 66],
  ["remote", "uint8_t", 67],
  ["dryRun", "uint8_t", 68],
  ["noAtime", "uint8_t", 69],
  ["maxConnections", "uint32_t", 72],
  ["searchLimit", "uint32_t", 76],
  ["searchNearest", "uint8_t", 80],
  ["noGc", "uint8_t", 81],
  ["inMemory", "uint8_t", 82],
  ["fileCountLimit", "uint64_t", 88],
  ["fileSizeLimit", "uint64_t", 96],
  ["compressTaskLimit", "uint64_t", 104],
  ["storeKeepAlive", "uint8_t", 112],
  ["storeKeepAliveSeconds", "uint64_t", 120],
  ["syncData", "uint8_t", 128],
  ["cache", "uint8_t", 129],
];
const GLOBAL_ARGS_SIZE = 136;

describe("the arguments every call into the version control library carries", () => {
  it("is checked against the header of the version that is pinned", () => {
    // Moving the pin fails here on purpose: read the new header, bring
    // src/lore/abi.ts and the table above up to it, and then change this.
    expect(LORELIB_VERSION).toBe(HEADER_VERSION);
  });

  it("declares every field of the header, in its order and with its type", () => {
    expect(Object.entries(LORE_STRUCTS.LoreGlobalArgs)).toEqual(
      GLOBAL_ARGS.map(([field, type]) => [field, type]),
    );
  });

  it("is laid out in memory as the header lays it out", () => {
    // Built without names, because koffi's registry is process-wide and
    // src/lore/library.ts registers the named ones. No shared library is
    // loaded, so this runs on a host lorelib is not published for.
    const text = koffi.struct({ ...LORE_STRUCTS.LoreString });
    const globals = koffi.struct(
      Object.fromEntries(
        Object.entries(LORE_STRUCTS.LoreGlobalArgs).map(([field, type]) => [
          field,
          type === "LoreString" ? text : type,
        ]),
      ),
    );

    expect(GLOBAL_ARGS.map(([field]) => [field, koffi.offsetof(globals, field)])).toEqual(
      GLOBAL_ARGS.map(([field, , offset]) => [field, offset]),
    );
    expect(koffi.sizeof(globals)).toBe(GLOBAL_ARGS_SIZE);
  });
});
