/**
 * What happened: the rows behind a timeline and a contribution graph.
 *
 * Written as things happen — a thread opened, a comment, a to-do finished —
 * and, for commits, by the refresh pass when it sees revisions it has not
 * recorded (src/projects/refresh.ts). Read with the caller's visibility: a row
 * about a project is shown to the project's members, and a private row to its
 * own account only.
 *
 * A commit's author is a string the pushing client wrote; loreserver does not
 * check it (docs/refactor-plan.zh.md §10). It is matched to an account by
 * username, address or display name where one matches, and the row keeps the
 * string either way, so a match is a convenience and never proof.
 */
import type { DatabaseSync } from "node:sqlite";

import { integerColumn, optionalTextColumn, type Row } from "../identity/database.js";
import { eachUser, findUserById, type UserRecord } from "../identity/users.js";
import { visibleProjectIds } from "../projects/members.js";
import { isSnapshotMessage, isVersion, versionsOf } from "../authority/versions.js";
import type { TeamActivity, TeamActivityDay, TeamActivityKind } from "../team/protocol.js";

/** The longest summary kept: a line, not a document. */
const SUMMARY_LIMIT = 200;

export interface NewActivity {
  readonly accountId?: string;
  readonly actorLabel?: string;
  readonly projectId?: string;
  readonly kind: TeamActivityKind;
  readonly ref?: string;
  readonly summary?: string;
  readonly private?: boolean;
  readonly at?: number;
}

function clip(text: string | undefined): string | null {
  if (text === undefined) return null;
  const line = text.replace(/\s+/g, " ").trim();
  return line === "" ? null : line.slice(0, SUMMARY_LIMIT);
}

export function recordActivity(database: DatabaseSync, entry: NewActivity): void {
  database
    .prepare(
      `INSERT OR IGNORE INTO activity (account_id, actor_label, project_id, kind, ref, summary, private, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.accountId ?? null,
      entry.actorLabel ?? null,
      entry.projectId ?? null,
      entry.kind,
      entry.ref ?? null,
      clip(entry.summary),
      entry.private === true ? 1 : 0,
      entry.at ?? Date.now(),
    );
}

/**
 * The account a commit author string names, if one does.
 *
 * What loreserver itself puts there is the id of the account whose token was
 * presented. Studio writes `Name <address>`, a bare name, or a username. Tried in that
 * order of confidence: an exact address, an exact username, an exact display
 * name. Two accounts with one display name match neither.
 */
export function accountForAuthor(database: DatabaseSync, author: string | undefined): UserRecord | undefined {
  if (author === undefined || author.trim() === "") return undefined;
  const match = /^(.*?)\s*<([^>]+)>\s*$/.exec(author.trim());
  const name = (match?.[1] ?? author).trim().toLowerCase();
  const address = match?.[2]?.trim().toLowerCase();
  const byId = findUserById(database, name);
  if (byId !== undefined) return byId;
  const users = [...eachUser(database)];
  if (address !== undefined) {
    const byAddress = users.find((user) => user.email?.toLowerCase() === address);
    if (byAddress !== undefined) return byAddress;
  }
  const byUsername = users.find((user) => user.username === name);
  if (byUsername !== undefined) return byUsername;
  const byName = users.filter((user) => user.displayName.trim().toLowerCase() === name);
  return byName.length === 1 ? byName[0] : undefined;
}

/** How far apart two edits may be and still be one stretch of work. */
export const EDIT_STRETCH_MS = 30 * 60_000;

/**
 * Count one edit an account made to a team project's documents.
 *
 * Folded into the account's latest `edit` row for the project when that row is less than
 * {@link EDIT_STRETCH_MS} old - its count goes up and its time moves to now - and a new row
 * otherwise. A timeline then says "made 42 edits" once rather than forty-two times, and a
 * contribution graph counts stretches of work, as it counts commits, rather than keystrokes.
 */
export function recordEdit(database: DatabaseSync, entry: { accountId: string; projectId: string; at?: number }): void {
  const at = entry.at ?? Date.now();
  const latest = database
    .prepare(
      `SELECT id FROM activity WHERE account_id = ? AND project_id = ? AND kind = 'edit' AND at >= ?
        ORDER BY at DESC LIMIT 1`,
    )
    .get(entry.accountId, entry.projectId, at - EDIT_STRETCH_MS) as { id: number } | undefined;
  if (latest !== undefined) {
    database.prepare("UPDATE activity SET count = count + 1, at = ? WHERE id = ?").run(at, latest.id);
    return;
  }
  database
    .prepare(
      `INSERT INTO activity (account_id, actor_label, project_id, kind, ref, summary, private, at, count)
       VALUES (?, NULL, ?, 'edit', NULL, NULL, 0, ?, 1)`,
    )
    .run(entry.accountId, entry.projectId, at);
}

/** What the first version of a project put up as a package says. The server writes it, under the account it reads repositories as. */
export function importMessage(projectName: string): string {
  return `Imported from a project package (${projectName})`;
}

/** Say who put a package up: the revision itself names the account the server reads as. */
export function recordImport(database: DatabaseSync, projectId: string, accountId: string, revision: string | undefined, projectName: string): void {
  if (revision === undefined) return;
  recordActivity(database, { accountId, projectId, kind: "commit", ref: revision, summary: importMessage(projectName) });
  // A refresh may have come by between the revision and this, and recorded it as nobody's.
  database.prepare("UPDATE activity SET account_id = ?, actor_label = NULL WHERE project_id = ? AND kind = 'commit' AND ref = ? AND account_id IS NULL").run(accountId, projectId, revision);
}

/** Whether the server wrote a revision itself, so that its author is not who did the work. */
function serverWrote(message: string | undefined): boolean {
  return isSnapshotMessage(message) || message?.startsWith("Imported from a project package (") === true;
}

const ACCOUNT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Who to say a revision is by: whoever its version or its commit row names, else
 * the account its author string names. An author that is an id nobody has any
 * more is nobody's name, and is left out rather than shown.
 */
export function revisionAuthor(database: DatabaseSync, projectId: string, revision: { readonly id?: string; readonly by?: string; readonly message?: string }): string | undefined {
  if (revision.id !== undefined) {
    const saved = versionsOf(database, projectId, [revision.id]).get(revision.id);
    if (saved !== undefined) return saved.savedBy ?? (saved.participants.length > 0 ? saved.participants.join(", ") : undefined);
    const row = database.prepare("SELECT account_id FROM activity WHERE project_id = ? AND kind = 'commit' AND ref = ?").get(projectId, revision.id) as Row | undefined;
    const accountId = row === undefined ? undefined : optionalTextColumn(row, "account_id");
    const account = accountId === undefined ? undefined : findUserById(database, accountId);
    if (account !== undefined) return account.username;
  }
  if (revision.by === undefined || !ACCOUNT_ID.test(revision.by.trim())) return revision.by;
  return serverWrote(revision.message) ? undefined : findUserById(database, revision.by.trim())?.username;
}

/** Record commits Team has read, once each. */
export function recordCommits(
  database: DatabaseSync,
  projectId: string,
  revisions: readonly { readonly id: string; readonly at?: number; readonly by?: string; readonly message?: string }[],
): number {
  let added = 0;
  for (const revision of revisions) {
    // A version the project authority wrote is under the account the server reads as, whoever did
    // the work: the work is counted as edits, and a version saved by hand as a `version` row.
    if (isSnapshotMessage(revision.message) || isVersion(database, projectId, revision.id)) continue;
    const account = serverWrote(revision.message) ? undefined : accountForAuthor(database, revision.by);
    const result = database
      .prepare(
        `INSERT OR IGNORE INTO activity (account_id, actor_label, project_id, kind, ref, summary, private, at)
         VALUES (?, ?, ?, 'commit', ?, ?, 0, ?)`,
      )
      .run(account?.id ?? null, revision.by ?? null, projectId, revision.id, clip(revision.message), revision.at ?? Date.now());
    added += Number(result.changes);
  }
  return added;
}

/** Whether Team has recorded any commit for a project yet. */
export function knowsCommitsOf(database: DatabaseSync, projectId: string): boolean {
  return database.prepare("SELECT 1 FROM activity WHERE project_id = ? AND kind = 'commit' LIMIT 1").get(projectId) !== undefined;
}

/** Whether one revision is already recorded. */
export function knowsCommit(database: DatabaseSync, projectId: string, revision: string): boolean {
  return (
    database.prepare("SELECT 1 FROM activity WHERE project_id = ? AND kind = 'commit' AND ref = ?").get(projectId, revision) !==
    undefined
  );
}

/** The visibility clause and its parameters, for one caller. */
function visibleTo(database: DatabaseSync, viewer: UserRecord): { clause: string; params: string[] } {
  const projects = [...visibleProjectIds(database, viewer)];
  const placeholders = projects.map(() => "?").join(", ");
  return {
    clause:
      `((project_id IS NULL OR project_id IN (${placeholders || "NULL"})) ` +
      "AND (private = 0 OR account_id = ?))",
    params: [...projects, viewer.id],
  };
}

/** The name kept beside a row with no account; an account's id kept there by an earlier version is read as the account. */
function labelOf(database: DatabaseSync, label: string | undefined, summary: string | undefined): string | undefined {
  if (label === undefined || !ACCOUNT_ID.test(label)) return label;
  const user = serverWrote(summary) ? undefined : findUserById(database, label);
  return user === undefined ? "NarraLeaf Team" : user.displayName || user.username;
}

function toActivity(database: DatabaseSync, row: Row): TeamActivity {
  const accountId = optionalTextColumn(row, "account_id");
  const account = accountId === undefined ? undefined : findUserById(database, accountId);
  const project = optionalTextColumn(row, "project_id");
  const ref = optionalTextColumn(row, "ref");
  const summary = optionalTextColumn(row, "summary");
  const count = row["count"] === undefined || row["count"] === null ? 1 : Number(row["count"]);
  return {
    id: integerColumn(row, "id"),
    kind: (optionalTextColumn(row, "kind") ?? "comment") as TeamActivityKind,
    ...(project === undefined ? {} : { project }),
    ...(ref === undefined ? {} : { ref }),
    ...(summary === undefined ? {} : { summary }),
    ...(account === undefined ? {} : { account: account.username }),
    actor: account?.displayName || account?.username || labelOf(database, optionalTextColumn(row, "actor_label"), summary) || "?",
    at: integerColumn(row, "at"),
    ...(count === 1 ? {} : { count }),
  };
}

/** A page of activity the viewer may see, for one account or one project or both, newest first. */
export function listActivity(
  database: DatabaseSync,
  viewer: UserRecord,
  query: { accountId?: string; projectId?: string; before?: number; limit: number },
): { activity: TeamActivity[]; cursor?: number } {
  const visible = visibleTo(database, viewer);
  const where = [visible.clause];
  const params: (string | number)[] = [...visible.params];
  if (query.accountId !== undefined) {
    where.push("account_id = ?");
    params.push(query.accountId);
  }
  if (query.projectId !== undefined) {
    where.push("project_id = ?");
    params.push(query.projectId);
  }
  if (query.before !== undefined) {
    where.push("id < ?");
    params.push(query.before);
  }
  const rows = database
    .prepare(`SELECT * FROM activity WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`)
    .all(...params, query.limit + 1) as Row[];
  const page = rows.slice(0, query.limit).map((row) => toActivity(database, row));
  const last = page.at(-1);
  return rows.length > query.limit && last !== undefined ? { activity: page, cursor: last.id } : { activity: page };
}

/**
 * How many things one account did each day, as the viewer may see them, in the
 * viewer's time zone (`tzOffsetMinutes`, as `Date#getTimezoneOffset` gives it:
 * minutes to add to local time to reach UTC).
 */
export function activityHeatmap(
  database: DatabaseSync,
  viewer: UserRecord,
  query: { accountId: string; tzOffsetMinutes: number; days: number; now?: number },
): TeamActivityDay[] {
  const visible = visibleTo(database, viewer);
  const since = (query.now ?? Date.now()) - query.days * 86_400_000;
  const shift = -query.tzOffsetMinutes * 60_000;
  const rows = database
    .prepare(
      `SELECT date((at + ?) / 1000, 'unixepoch') AS day, COUNT(*) AS count FROM activity
        WHERE ${visible.clause} AND account_id = ? AND at >= ?
        GROUP BY day ORDER BY day`,
    )
    .all(shift, ...visible.params, query.accountId, since) as Row[];
  return rows.map((row) => ({ day: String(row["day"]), count: integerColumn(row, "count") }));
}
