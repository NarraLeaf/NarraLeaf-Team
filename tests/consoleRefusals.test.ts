import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

interface Refusals {
  readonly REFUSALS: readonly (readonly [RegExp, string])[];
  refusalPhrase(raw: string): string | undefined;
}
const refusals = (await import(new URL("../web/src/refusals.ts", import.meta.url).href)) as Refusals;

function sources(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
}

describe("what the console says for a refusal", () => {
  it("knows sentences the server still writes", () => {
    const written = sources(join(root, "src")).join("\n");
    // The first three are the browser's and the socket's own words.
    const gone = refusals.REFUSALS.slice(3).filter(([pattern]) => !pattern.test(written) && !new RegExp(pattern.source.replaceAll("^", ""), "i").test(written));
    expect(gone.map(([, phrase]) => phrase)).toEqual([]);
  });

  it("says the reason rather than the kind", () => {
    expect(refusals.refusalPhrase("a password must be at least 10 characters. There are no rules about which characters")).toBe("errPasswordShort");
    expect(refusals.refusalPhrase('"Lin Xia" cannot be a username. A username is 2 to 32 characters of a-z')).toBe("errUsernameShape");
    expect(refusals.refusalPhrase("this project is archived; restore it to change anything in it")).toBe("errArchived");
    expect(refusals.refusalPhrase("only an owner of this project may archive it")).toBe("errForbidden");
    expect(refusals.refusalPhrase("there is no project of that id on this server")).toBe("errNotFound");
    expect(refusals.refusalPhrase("that package holds no NarraLeaf project (there is no .nlproj file at its top)")).toBe("errPackageNot");
    // Nothing is guessed from a word that could mean anything: the server's own sentence is shown instead.
    expect(refusals.refusalPhrase("there is no reason to")).toBeUndefined();
    expect(refusals.refusalPhrase("the server caught fire")).toBeUndefined();
  });
});
