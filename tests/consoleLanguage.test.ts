/**
 * The console in a language that is not the browser's: dates follow the
 * language chosen, and a sentence with a link in it keeps the link in place.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const path = "../web/src/i18n.ts";

async function consoleIn(chosen: string, browser: string) {
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: () => chosen });
  vi.stubGlobal("navigator", { language: browser });
  vi.stubGlobal("document", { documentElement: {} });
  return (await import(path)) as { locale: string; around: (phrase: string, name: string) => readonly [string, string]; t: (phrase: string) => string };
}

afterEach(() => vi.unstubAllGlobals());

describe("the console's language", () => {
  it("writes dates in the language chosen, not the browser's", async () => {
    expect((await consoleIn("ja", "en-US")).locale).toBe("ja-JP");
    expect((await consoleIn("zh", "en-US")).locale).toBe("zh-CN");
  });

  it("keeps the browser's own form of the language when it is the one shown", async () => {
    expect((await consoleIn("en", "en-GB")).locale).toBe("en-GB");
  });

  it("puts the link of the beta notice where each language has it", async () => {
    const ja = await consoleIn("ja", "ja");
    expect(ja.around("betaNotice", "link")).toEqual(["NarraLeaf Team WebUI はベータ版で、一部のページや機能に不具合や未実装の部分がある。フィードバックは ", " へ"]);
  });
});

describe("the words of the Chinese console", () => {
  it("uses one word for one thing", () => {
    const source = readFileSync(new URL("../web/src/i18n.ts", import.meta.url), "utf8");
    const chinese = source.slice(source.indexOf("const zh = {"), source.indexOf("const en: typeof zh = {"));
    // 资产, 对白, 审核 and 项目 are what Studio and the rest of the console say.
    expect(chinese.match(/^.*(资源|台词|评审|工程|分享链接).*$/gm) ?? []).toEqual([]);
  });
});
