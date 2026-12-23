/**
 * The script as a list of the lines a player reads, and what is known of each: how long it is,
 * whether it is translated, and whether it has a recording. Reads what a revision's files say;
 * nothing here draws anything.
 */
import { sourceHash } from "@narraleaf/project-view";

import { eachScene, type Place, type ProjectData } from "./projectData";

/** One line a player reads, wherever it is. */
export interface Line {
  readonly textId: string | undefined;
  readonly text: string;
  /** What a translation of the line is checked against. */
  readonly source: string;
  readonly kind: "narration" | "dialogue" | "choice" | "option";
  /** A character id, a bare name, or nothing for narration. */
  readonly speaker: string | undefined;
  readonly speakerName: string;
  readonly place: Place;
}

export function linesOf(data: ProjectData): Line[] {
  return eachScene(data).flatMap(({ scene, place }) =>
    scene.rows.flatMap((row, index): Line[] => {
      if (row.disabled) return [];
      const at = { ...place, rowId: row.id, line: index + 1 };
      switch (row.kind) {
        case "narration":
        case "choice":
        case "option":
          return row.text.trim() === "" ? [] : [{ textId: row.textId, text: row.text, source: row.source ?? row.text, kind: row.kind, speaker: undefined, speakerName: "", place: at }];
        case "dialogue": {
          const speaker = row.speaker === undefined ? undefined : "characterId" in row.speaker ? row.speaker.characterId : row.speaker.name;
          const speakerName =
            row.speaker === undefined ? "？" : "characterId" in row.speaker ? (data.characters.get(row.speaker.characterId)?.name ?? "？") : row.speaker.name;
          return row.text.trim() === "" ? [] : [{ textId: row.textId, text: row.text, source: row.source ?? row.text, kind: "dialogue", speaker, speakerName, place: at }];
        }
        default:
          return [];
      }
    }),
  );
}

const CJK = /[぀-ヿ㐀-鿿豈-﫿가-힯]/gu;

/** How long a piece of text is: characters without spaces, and words (each CJK character one). */
export function measure(text: string): { chars: number; cjk: number; words: number } {
  const cjk = text.match(CJK)?.length ?? 0;
  const latin = text.replace(CJK, " ").split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  return { chars: text.replace(/\s+/gu, "").length, cjk, words: cjk + latin };
}

/** Reading at about 400 CJK characters or 230 words a minute, and half a second per click. */
export function minutesOf(lines: readonly Line[]): number {
  let cjk = 0;
  let latin = 0;
  for (const line of lines) {
    const size = measure(line.text);
    cjk += size.cjk;
    latin += size.words - size.cjk;
  }
  return cjk / 400 + latin / 230 + (lines.length * 0.5) / 60;
}

/* ------------------------------------------------- translation and voice files */

/** Where a translation stands. `stale` is a translation of wording the line no longer has. */
export type UnitStatus = "untranslated" | "stale" | "machine" | "translated" | "reviewed";
export const UNIT_STATUSES: readonly UnitStatus[] = ["untranslated", "stale", "machine", "translated", "reviewed"];

export interface Unit {
  readonly target: string;
  readonly status: Exclude<UnitStatus, "stale">;
  readonly sourceHash: string | undefined;
}

const STORED_STATUSES = ["untranslated", "machine", "translated", "reviewed"] as const;

export function readUnit(value: Record<string, unknown>): Unit {
  const target = typeof value["target"] === "string" ? value["target"] : "";
  const status = STORED_STATUSES.find((name) => name === value["status"]) ?? (target === "" ? "untranslated" : "translated");
  return { target, status, sourceHash: typeof value["sourceHash"] === "string" && value["sourceHash"] !== "" ? value["sourceHash"] : undefined };
}

/** A recording Studio has tied to the line: the asset it plays. */
export function readClip(value: Record<string, unknown>): string | undefined {
  return typeof value["assetId"] === "string" && value["assetId"] !== "" ? value["assetId"] : undefined;
}

export function statusOf(line: Line, units: ReadonlyMap<string, Unit> | undefined): UnitStatus {
  const unit = line.textId === undefined ? undefined : units?.get(line.textId);
  if (unit === undefined || unit.target.trim() === "") return "untranslated";
  if (unit.sourceHash !== undefined && unit.sourceHash !== sourceHash(line.source)) return "stale";
  return unit.status === "untranslated" ? "translated" : unit.status;
}

export function counts(lines: readonly Line[], units: ReadonlyMap<string, Unit> | undefined): Record<UnitStatus, number> {
  const out: Record<UnitStatus, number> = { untranslated: 0, stale: 0, machine: 0, translated: 0, reviewed: 0 };
  for (const line of lines) if (line.textId !== undefined) out[statusOf(line, units)] += 1;
  return out;
}

/** The language a voice sheet opens on: one with recordings that is nobody's translation is the one the story is written in. */
export function voiceLocaleOf(recorded: readonly string[], translated: readonly string[]): string | undefined {
  return recorded.find((locale) => !translated.includes(locale)) ?? recorded[0];
}
