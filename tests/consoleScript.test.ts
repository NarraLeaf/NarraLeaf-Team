/**
 * What the progress pages count: which translations still say what the line
 * says, which language a voice sheet opens on, and which stories were counted.
 */
import { describe, expect, it } from "vitest";

import { readStoryDocument, sourceHash } from "../project-view/src/index.js";
// The console is compiled for a browser, by its own settings; it is loaded by a path this file's compiler does not follow.
const path = "../web/src/script.ts";
const { counts, minutesOf, readUnit, statusOf, voiceLocaleOf } = (await import(path)) as {
  counts: (lines: readonly unknown[], units: ReadonlyMap<string, unknown>) => Record<string, number>;
  minutesOf: (lines: readonly unknown[]) => number;
  readUnit: (value: Record<string, unknown>) => unknown;
  statusOf: (line: unknown, units: ReadonlyMap<string, unknown>) => string;
  voiceLocaleOf: (recorded: readonly string[], translated: readonly string[]) => string | undefined;
};

const line = (text: string, textId = "t1", source = text) => ({
  textId,
  text,
  source,
  kind: "dialogue",
  speaker: "c1",
  speakerName: "小雨",
  place: { storyId: "s", storyName: "S", sceneId: "a", sceneName: "A", rowId: "r", line: 1 },
});

describe("a translation", () => {
  it("counts while it is of what the line says, by the mark Studio keeps", () => {
    // Taken from a project Studio wrote.
    expect(sourceHash("要下雨了哦。")).toBe("fnv1a:2bb56b87");
    const units = new Map([["t1", readUnit({ target: "It's going to rain, you know.", status: "translated", sourceHash: "fnv1a:2bb56b87" })]]);
    expect(statusOf(line("要下雨了哦。"), units)).toBe("translated");
    expect(statusOf(line("要下雪了哦。"), units)).toBe("stale");
    expect(counts([line("要下雪了哦。"), line("另一句", "t2")], units)).toMatchObject({ translated: 0, stale: 1, untranslated: 1 });
  });

  it("is checked against the line as a translator is given it, with values numbered", () => {
    const view = readStoryDocument({
      schemaVersion: 32,
      scenes: { a: { id: "a", name: "A", rootBlockIds: ["b"], blocks: { b: { id: "b", kind: "nodeAction", payload: { action: "narration", text: { textId: "t1", value: "你好，，再见", rich: [{ text: "你好，" }, { interpolation: { variableId: "v" } }, { pause: 200 }, { text: "，再见" }] } } } } } },
    });
    if (!view.supported) throw new Error("not supported");
    expect(view.scenes["a"]?.rows[0]).toMatchObject({ text: "你好，，再见", source: "你好，{0}，再见" });
  });
});

describe("the voice sheet", () => {
  it("opens on the language recorded that nobody translated into, which is the story's own", () => {
    expect(voiceLocaleOf(["ja", "zh"], ["en", "ja"])).toBe("zh");
    expect(voiceLocaleOf(["ja"], ["en", "ja"])).toBe("ja");
    expect(voiceLocaleOf([], ["en"])).toBeUndefined();
  });
});

describe("reading time", () => {
  it("tells short scenes apart", () => {
    expect(minutesOf([line("一".repeat(40))])).toBeLessThan(minutesOf([line("一".repeat(200))]));
  });
});
