/**
 * How far a project has come: how long its script is, how much of it is translated and
 * recorded, the words its translators agreed on, and its milestones on a calendar.
 *
 * The script, the translations and the voice files are read in the browser from the
 * revision's files, as every other page does; the server keeps only what it has to - the
 * glossary, milestones, to-dos and templates.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  projectMilestonesTopic,
  projectTodosTopic,
  type TeamGlossaryEntry,
  type TeamMilestone,
  type TeamProjectRole,
  type TeamProjectTemplate,
  type TeamTodo,
} from "@narraleaf/team-protocol";

import { fetchJson, type Tree } from "./files";
import { locale, t, type Phrase } from "./i18n";
import { Icon } from "./Icon";
import { eachScene, useProjectData, type ProjectData } from "./projectData";
import { MilestoneEditor } from "./Review";
import { PROGRESS_MENU, type ProgressSection } from "./routes";
import { counts, linesOf, measure, minutesOf, readClip, readUnit, UNIT_STATUSES, voiceLocaleOf, type Line, type Unit, type UnitStatus } from "./script";
import type { TeamConnection } from "./socket";
import { Blankslate, confirmAction, Flash, FormDialog, SelectPanel, Skeleton, toast, toastError, UnderlineNav } from "./ui";

const SECTION_PHRASE: Record<ProgressSection, Phrase> = {
  stats: "progressStats",
  localization: "progressLocalization",
  glossary: "progressGlossary",
  voice: "progressVoice",
  roadmap: "progressRoadmap",
  templates: "progressTemplates",
};

/* ------------------------------------------------------------- the script */

function formatMinutes(minutes: number): string {
  if (minutes < 1) return t("progressSeconds", { seconds: String(Math.max(5, Math.round((minutes * 60) / 5) * 5)) });
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return hours === 0 ? t("progressMinutes", { minutes: String(rest) }) : t("progressHours", { hours: String(hours), minutes: String(rest) });
}

/* ------------------------------------------------- translation and voice files */

const LOCALIZATION_FILE = /^editor\/localization\/([A-Za-z0-9_-]+)\.json$/u;
const VOICE_FILE = /^editor\/voice\/([A-Za-z0-9_-]+)\.json$/u;

function unitsOf<T>(json: unknown, read: (value: Record<string, unknown>) => T | undefined): ReadonlyMap<string, T> {
  const units = typeof json === "object" && json !== null ? (json as Record<string, unknown>)["units"] : undefined;
  const out = new Map<string, T>();
  if (typeof units !== "object" || units === null) return out;
  for (const [id, value] of Object.entries(units as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const unit = read(value as Record<string, unknown>);
    if (unit !== undefined) out.set(id, unit);
  }
  return out;
}

/** Every `<locale>.json` under one folder of the revision, read. */
function useLocaleFiles<T>(projectId: string, tree: Tree | undefined, pattern: RegExp, read: (value: Record<string, unknown>) => T | undefined) {
  const [files, setFiles] = useState<ReadonlyMap<string, ReadonlyMap<string, T>> | undefined>(undefined);
  useEffect(() => {
    if (tree === undefined) return undefined;
    let live = true;
    const wanted = tree.files.flatMap((file) => {
      const locale = pattern.exec(file.path)?.[1];
      return locale === undefined || locale === "keys" ? [] : [{ locale, path: file.path }];
    });
    void Promise.all(
      wanted.map(async ({ locale, path }) => {
        try {
          return [locale, unitsOf(await fetchJson(projectId, tree.revision, path), read)] as const;
        } catch {
          return [locale, new Map<string, T>()] as const;
        }
      }),
    ).then((read) => {
      if (live) setFiles(new Map(read));
    });
    return () => {
      live = false;
    };
  }, [projectId, tree, pattern, read]);
  return files;
}

/* ------------------------------------------------------------------ page */

export function ProgressPage(props: {
  connection: TeamConnection;
  open: boolean;
  projectId: string;
  tree: Tree | undefined;
  role: TeamProjectRole | undefined;
  me: string;
  operator: boolean;
  section: ProgressSection;
  go: (section: ProgressSection) => void;
  viewAt: (revision: string) => void;
}) {
  const { connection, open, projectId, tree, role, me, operator, section, go, viewAt } = props;
  const data = useProjectData(projectId, tree);
  const lines = useMemo(() => (data === undefined || data instanceof Error ? undefined : linesOf(data)), [data]);
  const translations = useLocaleFiles(projectId, tree, LOCALIZATION_FILE, readUnit);
  const clips = useLocaleFiles(projectId, tree, VOICE_FILE, readClip);
  const canWrite = role === "owner" || role === "editor";
  const tabs = PROGRESS_MENU.map((key) => ({ key, label: t(SECTION_PHRASE[key]) }));
  let body: ReactNode;
  if (section === "roadmap") body = <Roadmap connection={connection} open={open} projectId={projectId} role={role} me={me} viewAt={viewAt} />;
  else if (section === "templates" && role === "owner") body = <Templates connection={connection} open={open} projectId={projectId} me={me} operator={operator} />;
  else if (data instanceof Error) body = <Flash error={data} />;
  else if (data === undefined || lines === undefined) body = <Skeleton rows={6} />;
  else if (section === "localization") body = <Localization data={data} lines={lines} translations={translations} />;
  else if (section === "glossary")
    body = <Glossary connection={connection} open={open} projectId={projectId} canWrite={canWrite} lines={lines} translations={translations} />;
  else if (section === "voice") body = <Voice lines={lines} translations={translations} clips={clips} />;
  else body = <Stats data={data} lines={lines} />;
  return (
    <div className="progress-page">
      <UnderlineNav label={t("tabProgress")} tabs={tabs} active={section} onSelect={go} />
      {data === undefined || data instanceof Error || section === "roadmap" || section === "templates" ? null : <UnreadStories data={data} />}
      {body}
    </div>
  );
}

/** Says that part of the script could not be read, wherever what follows was counted from it. */
export function UnreadStories({ data }: { data: ProjectData }) {
  if (data.unread.length === 0) return null;
  const names = data.unread.filter((name) => name !== "");
  return <Flash tone="warning">{names.length === 0 ? t("storiesUnreadAll") : t("storiesUnread", { names: names.join(t("listComma")) })}</Flash>;
}

/* ----------------------------------------------------------------- stats */

function Bar({ share, tone }: { share: number; tone?: "accent" | "success" | "warning" | "danger" }) {
  return (
    <span className={`share-bar tone-${tone ?? "accent"}`}>
      <span style={{ width: `${Math.max(0, Math.min(100, Math.round(share * 100)))}%` }} />
    </span>
  );
}

function Stats({ data, lines }: { data: ProjectData; lines: readonly Line[] }) {
  const scenes = eachScene(data);
  if (lines.length === 0) {
    return (
      <Blankslate icon="book" title={t("progressNoLines")}>
        {t("progressNoLinesHint")}
      </Blankslate>
    );
  }
  const words = lines.reduce((sum, line) => sum + measure(line.text).words, 0);
  const choices = lines.filter((line) => line.kind === "choice").length;
  const options = lines.filter((line) => line.kind === "option").length;
  const bySpeaker = new Map<string, { name: string; lines: number; words: number; chars: number }>();
  for (const line of lines) {
    if (line.kind !== "dialogue" && line.kind !== "narration") continue;
    const key = line.kind === "narration" ? "" : (line.speaker ?? "?");
    const entry = bySpeaker.get(key) ?? { name: line.kind === "narration" ? t("progressNarration") : line.speakerName, lines: 0, words: 0, chars: 0 };
    const size = measure(line.text);
    bySpeaker.set(key, { ...entry, lines: entry.lines + 1, words: entry.words + size.words, chars: entry.chars + size.chars });
  }
  const speakers = [...bySpeaker.values()].sort((a, b) => b.words - a.words);
  const mostWords = Math.max(1, ...speakers.map((speaker) => speaker.words));
  const sceneRows = scenes.map(({ scene, place }) => {
    const here = lines.filter((line) => line.place.storyId === place.storyId && line.place.sceneId === place.sceneId);
    return {
      key: `${place.storyId}/${place.sceneId}`,
      name: data.stories.length > 1 ? `${place.storyName} · ${scene.name}` : scene.name,
      lines: here.length,
      words: here.reduce((sum, line) => sum + measure(line.text).words, 0),
      choices: here.filter((line) => line.kind === "choice").length,
      minutes: minutesOf(here),
    };
  });
  const mostSceneWords = Math.max(1, ...sceneRows.map((row) => row.words));
  return (
    <div className="progress-stats">
      <div className="stat-tiles">
        <Tile label={t("progressLines")} value={lines.length.toLocaleString(locale)} />
        <Tile label={t("progressWords")} value={words.toLocaleString(locale)} />
        <Tile label={t("progressScenes")} value={scenes.length.toLocaleString(locale)} />
        <Tile label={t("progressChoices")} value={t("progressChoicesValue", { choices: String(choices), options: String(options) })} />
        <Tile label={t("progressPlayTime")} value={formatMinutes(minutesOf(lines))} hint={t("progressPlayTimeHint")} />
      </div>
      <section>
        <h3>{t("progressBySpeaker")}</h3>
        <table className="data-table">
          <thead>
            <tr>
              <th>{t("progressSpeaker")}</th>
              <th className="num">{t("progressLines")}</th>
              <th className="num">{t("progressWords")}</th>
              <th className="num">{t("progressChars")}</th>
              <th aria-hidden />
            </tr>
          </thead>
          <tbody>
            {speakers.map((speaker) => (
              <tr key={speaker.name}>
                <td>{speaker.name}</td>
                <td className="num">{speaker.lines.toLocaleString(locale)}</td>
                <td className="num">{speaker.words.toLocaleString(locale)}</td>
                <td className="num">{speaker.chars.toLocaleString(locale)}</td>
                <td className="bar-cell">
                  <Bar share={speaker.words / mostWords} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section>
        <h3>{t("progressByScene")}</h3>
        <table className="data-table">
          <thead>
            <tr>
              <th>{t("progressScene")}</th>
              <th className="num">{t("progressLines")}</th>
              <th className="num">{t("progressWords")}</th>
              <th className="num">{t("progressChoicesShort")}</th>
              <th className="num">{t("progressPlayTime")}</th>
              <th aria-hidden />
            </tr>
          </thead>
          <tbody>
            {sceneRows.map((row) => (
              <tr key={row.key}>
                <td>{row.name}</td>
                <td className="num">{row.lines.toLocaleString(locale)}</td>
                <td className="num">{row.words.toLocaleString(locale)}</td>
                <td className="num">{row.choices}</td>
                <td className="num">{row.lines === 0 ? "—" : formatMinutes(row.minutes)}</td>
                <td className="bar-cell">
                  <Bar share={row.words / mostSceneWords} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="stat-tile" title={hint}>
      <span className="stat-value">{value}</span>
      <span className="muted small">{label}</span>
    </div>
  );
}

/* ---------------------------------------------------------- localization */

type Translations = ReadonlyMap<string, ReadonlyMap<string, Unit>> | undefined;

const STATUS_PHRASE: Record<UnitStatus, Phrase> = {
  untranslated: "l10nUntranslated",
  stale: "l10nStale",
  machine: "l10nMachine",
  translated: "l10nTranslated",
  reviewed: "l10nReviewed",
};

/** A language in the reader's own words: "日语" for `ja`. The code itself where the browser has no name for it. */
export function localeName(code: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** How much of every scene is translated into each language. A translation of wording the line no longer has does not count. */
function Localization({ data, lines, translations }: { data: ProjectData; lines: readonly Line[]; translations: Translations }) {
  if (translations === undefined) return <Skeleton rows={4} />;
  const locales = [...translations.keys()].sort();
  if (locales.length === 0) {
    return (
      <Blankslate icon="book" title={t("l10nNone")}>
        {t("l10nNoneHint")}
      </Blankslate>
    );
  }
  const tracked = lines.filter((line) => line.textId !== undefined);
  const cells = (here: readonly Line[]) =>
    locales.map((name) => {
      const count = counts(here, translations.get(name));
      const done = count.translated + count.reviewed;
      const rest = (["stale", "machine"] as const).filter((status) => count[status] > 0).map((status) => `${t(STATUS_PHRASE[status])} ${count[status]}`);
      return (
        <td
          key={name}
          className={`num matrix-cell ${here.length === 0 ? "" : done === here.length ? "cell-done" : done === 0 ? "cell-none" : "cell-part"}`}
          title={UNIT_STATUSES.map((status) => `${t(STATUS_PHRASE[status])} ${count[status]}`).join(" · ")}
        >
          {here.length === 0 ? "—" : `${done} / ${here.length}`}
          {rest.length > 0 ? <span className="muted small"> · {rest.join(" · ")}</span> : null}
        </td>
      );
    });
  return (
    <div className="progress-l10n">
      <p className="muted small">{t("l10nHint")}</p>
      <div className="matrix-scroll">
        <table className="data-table matrix">
          <thead>
            <tr>
              <th>{t("progressScene")}</th>
              {locales.map((name) => (
                <th key={name} className="num">
                  {localeName(name)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="matrix-total">
              <td>
                <strong>{t("l10nAll")}</strong>
              </td>
              {cells(tracked)}
            </tr>
            {eachScene(data).map(({ scene, place }) => (
              <tr key={`${place.storyId}/${place.sceneId}`}>
                <td>{data.stories.length > 1 ? `${place.storyName} · ${scene.name}` : scene.name}</td>
                {cells(tracked.filter((line) => line.place.storyId === place.storyId && line.place.sceneId === place.sceneId))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------- glossary */

function Glossary(props: { connection: TeamConnection; open: boolean; projectId: string; canWrite: boolean; lines: readonly Line[]; translations: Translations }) {
  const { connection, open, projectId, canWrite, lines, translations } = props;
  const [entries, setEntries] = useState<readonly TeamGlossaryEntry[] | undefined>(undefined);
  const [error, setError] = useState<unknown>(undefined);
  const [editing, setEditing] = useState<TeamGlossaryEntry | "new" | undefined>(undefined);
  const load = useCallback(() => {
    connection
      .call<{ entries: TeamGlossaryEntry[] }>("glossary.list", { project: projectId })
      .then((answer) => setEntries(answer.entries))
      .catch(setError);
  }, [connection, projectId]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);
  const locales = useMemo(
    () => [...new Set([...(translations?.keys() ?? []), ...(entries ?? []).flatMap((entry) => Object.keys(entry.translations))])].sort(),
    [translations, entries],
  );
  // A translated line whose source says the term, and whose translation does not say the agreed word.
  const misses = useMemo(() => {
    const out: { entry: TeamGlossaryEntry; locale: string; line: Line; target: string }[] = [];
    for (const entry of entries ?? []) {
      for (const [locale, word] of Object.entries(entry.translations)) {
        const units = translations?.get(locale);
        if (units === undefined || word.trim() === "") continue;
        for (const line of lines) {
          if (line.textId === undefined || !line.text.includes(entry.term)) continue;
          const target = units.get(line.textId)?.target ?? "";
          if (target.trim() !== "" && !target.toLowerCase().includes(word.toLowerCase())) out.push({ entry, locale, line, target });
          if (out.length >= 100) return out;
        }
      }
    }
    return out;
  }, [entries, translations, lines]);
  const remove = async (entry: TeamGlossaryEntry) => {
    if (!(await confirmAction({ title: t("glossaryDeleteTitle", { term: entry.term }), danger: true, confirmLabel: t("remove") }))) return;
    connection.call("glossary.delete", { project: projectId, id: entry.id }).then(load).catch(toastError);
  };
  if (error !== undefined) return <Flash error={error} />;
  if (entries === undefined) return <Skeleton rows={4} />;
  return (
    <div className="glossary">
      <div className="section-head">
        <p className="muted small">{t("glossaryHint")}</p>
        {canWrite ? (
          <button className="btn btn-primary btn-sm" onClick={() => setEditing("new")}>
            <Icon name="plus" size={14} /> {t("glossaryAdd")}
          </button>
        ) : null}
      </div>
      {editing === undefined ? null : (
        <GlossaryEditor
          connection={connection}
          projectId={projectId}
          entry={editing === "new" ? undefined : editing}
          locales={locales}
          close={(saved) => {
            setEditing(undefined);
            if (saved) load();
          }}
        />
      )}
      {entries.length === 0 ? (
        <Blankslate icon="tag" title={t("glossaryEmpty")} compact>
          {t("glossaryEmptyHint")}
        </Blankslate>
      ) : (
        <div className="matrix-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>{t("glossaryTerm")}</th>
                {locales.map((name) => (
                  <th key={name}>{localeName(name)}</th>
                ))}
                <th>{t("glossaryNote")}</th>
                <th aria-hidden />
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id}>
                  <td>
                    <strong>{entry.term}</strong>
                  </td>
                  {locales.map((name) => (
                    <td key={name}>{entry.translations[name] ?? <span className="muted">—</span>}</td>
                  ))}
                  <td className="muted small">{entry.note ?? ""}</td>
                  <td className="row-actions">
                    {canWrite ? (
                      <>
                        <button className="btn btn-invisible btn-sm" onClick={() => setEditing(entry)}>
                          {t("edit")}
                        </button>
                        <button className="btn btn-invisible btn-icon btn-sm" aria-label={t("remove")} title={t("remove")} onClick={() => void remove(entry)}>
                          <Icon name="trash" size={14} />
                        </button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {misses.length === 0 ? null : (
        <section>
          <h3 className="check-head check-warning">
            <Icon name="info" size={14} /> {t("glossaryMisses")} <span className="chip-count">{misses.length}</span>
          </h3>
          <ul className="check-list">
            {misses.map(({ entry, locale, line, target }) => (
              <li key={`${entry.id}/${locale}/${line.textId}`} className="check-item">
                <div className="glossary-miss">
                  <span className="check-text">{t("glossaryMiss", { term: entry.term, locale: localeName(locale), word: entry.translations[locale] ?? "" })}</span>
                  <span className="muted small">
                    {line.place.sceneName} · {line.text} → {target}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function GlossaryEditor(props: { connection: TeamConnection; projectId: string; entry: TeamGlossaryEntry | undefined; locales: readonly string[]; close: (saved: boolean) => void }) {
  const { connection, projectId, entry, close } = props;
  const [term, setTerm] = useState(entry?.term ?? "");
  const [note, setNote] = useState(entry?.note ?? "");
  const [words, setWords] = useState<Record<string, string>>({ ...entry?.translations });
  const [extra, setExtra] = useState("");
  const locales = [...new Set([...props.locales, ...Object.keys(words)])].sort();
  const save = async () => {
    const translations = Object.fromEntries(Object.entries(words).filter(([, word]) => word.trim() !== "").map(([locale, word]) => [locale, word.trim()]));
    await connection.call("glossary.set", {
      project: projectId,
      ...(entry === undefined ? {} : { id: entry.id }),
      term: term.trim(),
      translations,
      note: note.trim() === "" ? null : note.trim(),
    });
    toast(t("saved"));
    close(true);
    return false;
  };
  const addLocale = () => {
    setWords({ ...words, [extra.trim()]: words[extra.trim()] ?? "" });
    setExtra("");
  };
  const localeOk = /^[A-Za-z0-9_-]{1,35}$/u.test(extra.trim());
  return (
    <FormDialog
      title={entry === undefined ? t("glossaryAdd") : t("glossaryEditTitle", { term: entry.term })}
      submitLabel={t("save")}
      width={520}
      ready={term.trim() !== ""}
      onSubmit={save}
      onClose={() => close(false)}
    >
      <label className="form-field">
        <span className="form-label">{t("glossaryTerm")}</span>
        <input value={term} maxLength={200} required autoFocus onChange={(event) => setTerm(event.target.value)} />
      </label>
      {locales.length === 0 ? null : (
        <div className="form-field">
          <span className="form-label">{t("glossaryTranslations")}</span>
          <div className="locale-fields">
            {locales.map((locale) => (
              <label key={locale} className="locale-field">
                <span className="small">{localeName(locale)}</span>
                <input value={words[locale] ?? ""} maxLength={1000} onChange={(event) => setWords({ ...words, [locale]: event.target.value })} />
              </label>
            ))}
          </div>
        </div>
      )}
      <div className="form-field">
        <span className="form-label">{t("glossaryAddLocale")}</span>
        <span className="inline-field">
          <input
            value={extra}
            maxLength={35}
            placeholder="en, ja, zh-TW…"
            onChange={(event) => setExtra(event.target.value)}
            onKeyDown={(event) => {
              // Enter here adds the language rather than saving the whole entry.
              if (event.key === "Enter") {
                event.preventDefault();
                if (localeOk) addLocale();
              }
            }}
          />
          <button type="button" className="btn btn-sm" disabled={!localeOk} onClick={addLocale}>
            {t("add")}
          </button>
        </span>
      </div>
      <label className="form-field">
        <span className="form-label">{t("glossaryNote")}</span>
        <input value={note} maxLength={2000} onChange={(event) => setNote(event.target.value)} />
      </label>
    </FormDialog>
  );
}

/* ----------------------------------------------------------------- voice */

/**
 * One cell of the sheet.
 *
 * A spreadsheet runs a cell that begins with `=`, `+`, `-` or `@` as a formula, and one that
 * begins with a tab or a carriage return once it has stripped those. What goes into these cells
 * is a line of the script, a character's name, a retake note: text any member writes, opened
 * later on the machine of whoever keeps the recording sheet, where a formula can fetch an
 * address with the rest of the row in it. Such a cell is given a leading apostrophe, which a
 * spreadsheet reads as "this is text" and does not show. A number is written by this page and
 * stays a number.
 *
 * Every cell of the export goes through here, and nothing else writes one.
 */
export function csvCell(value: string | number | undefined): string {
  const written = value === undefined ? "" : String(value);
  const text = typeof value === "string" && /^[=+\-@\t\r]/u.test(written) ? `'${written}` : written;
  return /[",\n\r]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function download(name: string, text: string): void {
  // A BOM so a spreadsheet reads the CJK text as UTF-8.
  const url = URL.createObjectURL(new Blob(["﻿", text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * The script by who says it, and which lines have a recording in Studio; and the
 * sheet a voice actor works from.
 */
function Voice(props: { lines: readonly Line[]; translations: Translations; clips: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined }) {
  const { lines, translations, clips } = props;
  const [chosen, setChosen] = useState<string | undefined>(undefined);
  const [expanded, setExpanded] = useState<string | undefined>(undefined);
  const recorded = useMemo(() => [...(clips?.keys() ?? [])].sort(), [clips]);
  const translated = useMemo(() => [...(translations?.keys() ?? [])].sort(), [translations]);
  const spoken = useMemo(() => lines.filter((line) => line.kind === "dialogue" && line.textId !== undefined), [lines]);
  if (clips === undefined || translations === undefined) return <Skeleton rows={4} />;
  if (spoken.length === 0) {
    return (
      <Blankslate icon="music" title={t("voiceNoLines")}>
        {t("voiceNoLinesHint")}
      </Blankslate>
    );
  }
  // Before anything is recorded the sheet is the script as written, whatever language that is.
  const written = recorded.every((name) => translated.includes(name)) ? [""] : [];
  const locales = [...written, ...new Set([...recorded, ...translated])];
  const locale = chosen ?? voiceLocaleOf(recorded, translated) ?? "";
  const hasClip = (line: Line) => clips.get(locale)?.has(line.textId ?? "") === true;
  // What the actor reads: the line in the language they record, when it is translated.
  const script = (line: Line) => {
    const target = translations.get(locale)?.get(line.textId ?? "")?.target ?? "";
    return target.trim() === "" ? line.text : target;
  };
  const groups = [...new Set(spoken.map((line) => line.speaker ?? "?"))].map((speaker) => {
    const own = spoken.filter((line) => (line.speaker ?? "?") === speaker);
    return { speaker, name: own[0]?.speakerName ?? "？", lines: own };
  });
  const exportCsv = (rows: readonly Line[], name: string) => {
    const head = ["id", "scene", "line", "character", "text", "source", "audio"];
    const body = rows.map((line) =>
      [line.textId, line.place.sceneName, line.place.line, line.speakerName, script(line), line.text, t(hasClip(line) ? "voiceClip" : "voiceNotYet")].map(csvCell).join(","),
    );
    download(`${name}${locale === "" ? "" : `-${locale}`}.csv`, [head.join(","), ...body].join("\r\n"));
  };
  return (
    <div className="voice">
      <div className="section-head">
        <SelectPanel
          label={t("voiceLocale")}
          value={locale}
          onChange={setChosen}
          options={locales.map((name) => ({ value: name, label: name === "" ? t("voiceAsWritten") : localeName(name) }))}
          size="small"
        />
        <span className="spacer" />
        <button className="btn btn-sm" onClick={() => exportCsv(spoken, "script")}>
          <Icon name="download" size={14} /> {t("voiceExportAll")}
        </button>
      </div>
      <table className="data-table voice-table">
        <thead>
          <tr>
            <th>{t("progressSpeaker")}</th>
            <th className="num">{t("progressLines")}</th>
            <th className="num">{t("voiceClip")}</th>
            <th aria-hidden />
            <th aria-hidden />
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => {
            const done = group.lines.filter(hasClip).length;
            return [
              <tr key={group.speaker}>
                <td>
                  <button className="link" onClick={() => setExpanded(expanded === group.speaker ? undefined : group.speaker)} aria-expanded={expanded === group.speaker}>
                    <Icon name="caret" size={12} /> {group.name}
                  </button>
                </td>
                <td className="num">{group.lines.length}</td>
                <td className="num">{done}</td>
                <td className="bar-cell">
                  <Bar share={done / group.lines.length} tone={done === group.lines.length ? "success" : "accent"} />
                </td>
                <td className="row-actions">
                  <button className="btn btn-invisible btn-sm" onClick={() => exportCsv(group.lines, group.name)}>
                    <Icon name="download" size={14} /> CSV
                  </button>
                </td>
              </tr>,
              expanded === group.speaker ? (
                <tr key={`${group.speaker}-lines`} className="voice-lines-row">
                  <td colSpan={5}>
                    <ul className="voice-lines">
                      {group.lines.map((line) => (
                        <li key={line.textId}>
                          <span className={`badge voice-${hasClip(line) ? "clip" : "none"}`}>{t(hasClip(line) ? "voiceClip" : "voiceNotYet")}</span>
                          <span className="voice-text">{script(line)}</span>
                          <span className="muted small">{line.place.sceneName}</span>
                        </li>
                      ))}
                    </ul>
                  </td>
                </tr>
              ) : null,
            ];
          })}
        </tbody>
      </table>
      <p className="muted small">{t("voiceHint")}</p>
    </div>
  );
}

/* --------------------------------------------------------------- roadmap */

const DAY = 24 * 60 * 60 * 1000;

function dateInput(at: number): string {
  const day = new Date(at);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

/** A project's to-dos, kept current. */
function useProjectTodos(connection: TeamConnection, open: boolean, projectId: string): readonly TeamTodo[] | undefined {
  const [todos, setTodos] = useState<readonly TeamTodo[] | undefined>(undefined);
  useEffect(() => {
    if (!open) return undefined;
    const load = () =>
      void connection
        .call<{ todos: TeamTodo[] }>("todos.list", { project: projectId, includeDone: true })
        .then((answer) => setTodos(answer.todos))
        .catch(() => setTodos([]));
    load();
    return connection.subscribe(projectTodosTopic(projectId), load);
  }, [connection, open, projectId]);
  return todos;
}

/** A project's milestones, kept current; undefined while they load. */
export function useMilestoneList(connection: TeamConnection, open: boolean, projectId: string): readonly TeamMilestone[] | undefined {
  const [milestones, setMilestones] = useState<readonly TeamMilestone[] | undefined>(undefined);
  useEffect(() => {
    if (!open) return undefined;
    const load = () =>
      void connection
        .call<{ milestones: TeamMilestone[] }>("milestones.list", { project: projectId })
        .then((answer) => setMilestones(answer.milestones))
        .catch(() => setMilestones([]));
    load();
    return connection.subscribe(projectMilestonesTopic(projectId), load);
  }, [connection, open, projectId]);
  return milestones;
}

function Roadmap(props: { connection: TeamConnection; open: boolean; projectId: string; role: TeamProjectRole | undefined; me: string; viewAt: (revision: string) => void }) {
  const { connection, open, projectId, role, me, viewAt } = props;
  const canWrite = role === "owner" || role === "editor";
  const [editing, setEditing] = useState<TeamMilestone | undefined>(undefined);
  const milestones = useMilestoneList(connection, open, projectId);
  const todos = useProjectTodos(connection, open, projectId);
  const [adding, setAdding] = useState(false);
  if (milestones === undefined || todos === undefined) return <Skeleton rows={4} />;
  const now = Date.now();
  const ordered = [...milestones].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity) || a.createdAt - b.createdAt);
  const loose = todos.filter((todo) => todo.milestone === undefined && todo.status !== "done").length;
  return (
    <div className="roadmap">
      <div className="section-head">
        <p className="muted small">{t("roadmapHint")}</p>
        {canWrite ? (
          <button className="btn btn-primary btn-sm" onClick={() => setAdding(true)}>
            <Icon name="flag" size={14} /> {t("roadmapPlan")}
          </button>
        ) : null}
      </div>
      {adding ? <PlanMilestone connection={connection} projectId={projectId} close={() => setAdding(false)} /> : null}
      {editing === undefined ? null : <MilestoneEditor connection={connection} milestone={editing} close={() => setEditing(undefined)} />}
      {ordered.length === 0 ? (
        <Blankslate icon="flag" title={t("roadmapEmpty")} compact>
          {t("roadmapEmptyHint")}
        </Blankslate>
      ) : (
        <ol className="roadmap-list">
          {ordered.map((milestone) => {
            const own = todos.filter((todo) => todo.milestone === milestone.id);
            const done = own.filter((todo) => todo.status === "done").length;
            const late = milestone.dueAt !== undefined && milestone.dueAt < now && done < own.length;
            return (
              <li key={milestone.id} className={`roadmap-item${late ? " late" : ""}`}>
                <div className="roadmap-head">
                  <span className="roadmap-name">
                    <Icon name="flag" size={14} /> {milestone.name}
                  </span>
                  <span className={milestone.revision === "" ? "badge" : "badge tone-success"}>{t(milestone.revision === "" ? "roadmapPlanned" : "roadmapReached")}</span>
                  <span className={late ? "tone-danger small" : "muted small"}>
                    {milestone.dueAt === undefined
                      ? t("milestoneNoDate")
                      : milestone.dueAt < now
                        ? t("roadmapWasDue", { when: new Date(milestone.dueAt).toLocaleDateString(locale) })
                        : t("roadmapDueIn", { days: String(Math.floor((milestone.dueAt - new Date(now).setHours(0, 0, 0, 0)) / DAY)), when: new Date(milestone.dueAt).toLocaleDateString(locale) })}
                  </span>
                  <span className="spacer" />
                  {milestone.revision === "" ? null : (
                    <button className="btn btn-invisible btn-sm" onClick={() => viewAt(milestone.revision)}>
                      {t("viewThisRevision")}
                    </button>
                  )}
                  {canWrite && (role === "owner" || milestone.createdBy === me) ? (
                    <button className="btn btn-invisible btn-sm" onClick={() => setEditing(milestone)}>
                      {t("edit")}
                    </button>
                  ) : null}
                </div>
                {milestone.note === undefined ? null : <p className="muted small">{milestone.note}</p>}
                {own.length === 0 ? null : (
                  <div className="roadmap-body">
                    <div className="roadmap-count">
                      <Bar share={done / own.length} tone={done === own.length ? "success" : late ? "danger" : "accent"} />
                      <span className="small">{t("roadmapDone", { done: String(done), total: String(own.length) })}</span>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {loose > 0 ? <p className="muted small">{t("roadmapLoose", { count: String(loose) })}</p> : null}
    </div>
  );
}

function PlanMilestone({ connection, projectId, close }: { connection: TeamConnection; projectId: string; close: () => void }) {
  const [name, setName] = useState("");
  const [due, setDue] = useState(dateInput(Date.now() + 14 * DAY));
  const save = async () => {
    await connection.call("milestones.create", {
      project: projectId,
      name: name.trim(),
      ...(due === "" ? {} : { dueAt: new Date(`${due}T23:59:59`).getTime() }),
    });
    toast(t("saved"));
  };
  return (
    <FormDialog title={t("roadmapPlan")} submitLabel={t("save")} ready={name.trim() !== ""} onSubmit={save} onClose={close}>
      <label className="form-field">
        <span className="form-label">{t("roadmapName")}</span>
        <input value={name} maxLength={100} required autoFocus onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="form-field">
        <span className="form-label">{t("roadmapDue")}</span>
        <input type="date" value={due} onChange={(event) => setDue(event.target.value)} />
      </label>
    </FormDialog>
  );
}

/* ------------------------------------------------------------- templates */

function Templates({ connection, open, projectId, me, operator }: { connection: TeamConnection; open: boolean; projectId: string; me: string; operator: boolean }) {
  const [templates, setTemplates] = useState<readonly TeamProjectTemplate[] | undefined>(undefined);
  const [error, setError] = useState<unknown>(undefined);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const load = useCallback(() => {
    connection
      .call<{ templates: TeamProjectTemplate[] }>("templates.list", {})
      .then((answer) => setTemplates(answer.templates))
      .catch(setError);
  }, [connection]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);
  const apply = async (template: TeamProjectTemplate) => {
    const ok = await confirmAction({
      title: t("templateApplyTitle", { name: template.name }),
      body: t("templateApplyBody", {
        members: String(template.body.members?.length ?? 0),
        milestones: String(template.body.milestones?.length ?? 0),
        todos: String(template.body.todos?.length ?? 0),
      }),
      confirmLabel: t("templateApply"),
    });
    if (!ok) return;
    connection
      .call<{ members: string[]; milestones: number; todos: number; skipped: string[] }>("templates.apply", { project: projectId, template: template.id })
      .then((answer) =>
        toast(
          t("templateApplied", { members: String(answer.members.length), milestones: String(answer.milestones), todos: String(answer.todos) }),
          "success",
          answer.skipped.length === 0 ? undefined : t("templateSkipped", { names: answer.skipped.join("、") }),
        ),
      )
      .catch(toastError);
  };
  const remove = async (template: TeamProjectTemplate) => {
    if (!(await confirmAction({ title: t("templateDeleteTitle", { name: template.name }), danger: true, confirmLabel: t("remove") }))) return;
    connection.call("templates.delete", { template: template.id }).then(load).catch(toastError);
  };
  const save = async () => {
    await connection.call("templates.save", { name: name.trim(), fromProject: projectId, ...(description.trim() === "" ? {} : { description: description.trim() }) });
    toast(t("saved"));
    load();
  };
  if (error !== undefined) return <Flash error={error} />;
  if (templates === undefined) return <Skeleton rows={3} />;
  return (
    <div className="templates">
      <div className="section-head">
        <p className="muted small">{t("templatesHint")}</p>
        <button
          className="btn btn-primary btn-sm"
          onClick={() => {
            setName("");
            setDescription("");
            setSaving(true);
          }}
        >
          <Icon name="plus" size={14} /> {t("templateSaveTitle")}
        </button>
      </div>
      {templates.length === 0 ? (
        <Blankslate icon="grid" title={t("templatesEmpty")} compact>
          {t("templatesEmptyHint")}
        </Blankslate>
      ) : (
        <ul className="template-list">
          {templates.map((template) => (
            <li key={template.id} className="card template-item">
              <div>
                <strong>{template.name}</strong>
                {template.description === undefined ? null : <p className="muted small">{template.description}</p>}
                <p className="muted small">
                  {t("templateCounts", {
                    members: String(template.body.members?.length ?? 0),
                    milestones: String(template.body.milestones?.length ?? 0),
                    todos: String(template.body.todos?.length ?? 0),
                  })}
                  {template.createdBy === undefined ? "" : ` · @${template.createdBy}`}
                </p>
              </div>
              <div className="row-actions">
                <button className="btn btn-sm" onClick={() => void apply(template)}>
                  {t("templateApply")}
                </button>
                {template.createdBy === me || operator ? (
                  <button className="btn btn-invisible btn-icon btn-sm" aria-label={t("remove")} title={t("remove")} onClick={() => void remove(template)}>
                    <Icon name="trash" size={14} />
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {saving ? (
        <FormDialog title={t("templateSaveTitle")} lead={t("templateSaveHint")} submitLabel={t("templateSave")} ready={name.trim() !== ""} onSubmit={save} onClose={() => setSaving(false)}>
          <label className="form-field">
            <span className="form-label">{t("templateName")}</span>
            <input value={name} maxLength={100} required autoFocus onChange={(event) => setName(event.target.value)} />
          </label>
          <label className="form-field">
            <span className="form-label">{t("templateDescription")}</span>
            <textarea value={description} rows={3} maxLength={2000} onChange={(event) => setDescription(event.target.value)} />
          </label>
        </FormDialog>
      ) : null}
    </div>
  );
}
