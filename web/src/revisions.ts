/**
 * What to call a version. Its id is for the server: a person sees the name it
 * was saved with, or when it was saved, and what the server itself writes for
 * a version - an import, a restore - is said in the reader's language.
 */
import { useCallback, useEffect, useState } from "react";
import type { TeamDocVersion } from "@narraleaf/team-protocol";

import { locale, t } from "./i18n";
import type { TeamConnection } from "./socket";

export interface Revision {
  readonly id: string;
  readonly message?: string;
  readonly by?: string;
  readonly at?: number;
  /** What the server knows about a revision it wrote as a history version. */
  readonly version?: TeamDocVersion;
}

/** The line every server-written version ends with; a version saved by hand has its name above it. */
const SNAPSHOT_TRAILER = /(?:^|\n\n)Team snapshot at seq \d+\s*$/;

/** A version's message as a person reads it: its first line, or what the server's own words for an import or a restore say. */
export function messageTitle(message: string): string {
  const line = message.replace(SNAPSHOT_TRAILER, "").trim().split("\n")[0] ?? "";
  const imported = /^Imported from a project package \((.*)\)$/.exec(line);
  if (imported !== null) return t("versionImported", { name: imported[1] ?? "" });
  return /^Restored [0-9a-f]{7,64}$/i.test(line) ? t("versionRestored") : line;
}

/** What an entry of the feed or a notification is about, in one line: a picture in a comment is said, not its place in the text. */
export function summaryLine(summary: string): string {
  return messageTitle(summary.replace(/\[\[attachment:[0-9a-f-]*(?:\]\])?/g, t("pictureInText")));
}

/** What to call a revision: a version's name, or the first line of a commit's message. Empty for one that has neither. */
export function revisionTitle(revision: Revision): string {
  return messageTitle(revision.version?.label ?? revision.message ?? "");
}

/** Whether the server saved this version on its own: in a list of versions, folded away by default. */
export function isAutoVersion(revision: Revision): boolean {
  if (revision.version !== undefined) return revision.version.auto;
  return SNAPSHOT_TRAILER.test(revision.message ?? "") && revisionTitle(revision) === "";
}

/** A version in one short phrase: its name, else when it was saved. */
export function revisionLabel(revision: Revision): string {
  const title = revisionTitle(revision);
  if (title !== "") return title;
  return revision.at === undefined ? t("versionAuto") : t("versionOf", { when: new Date(revision.at).toLocaleString(locale) });
}

/** Names the versions of a project by id, from its history; one further back than what was read is "an earlier version". */
export function useRevisionLabels(connection: TeamConnection, open: boolean, projectId: string, wanted: boolean): (id: string) => string {
  const [labels, setLabels] = useState<ReadonlyMap<string, string> | undefined>(undefined);
  useEffect(() => {
    if (!open || !wanted) return undefined;
    let live = true;
    connection
      .call<{ revisions: Revision[] }>("projects.history", { project: projectId, limit: 200 })
      .then((answer) => {
        if (live) setLabels(new Map(answer.revisions.map((revision) => [revision.id, revisionLabel(revision)])));
      })
      .catch(() => {
        if (live) setLabels(new Map());
      });
    return () => {
      live = false;
    };
  }, [connection, open, projectId, wanted]);
  return useCallback((id: string) => (labels === undefined ? "…" : (labels.get(id) ?? t("versionEarlier"))), [labels]);
}
