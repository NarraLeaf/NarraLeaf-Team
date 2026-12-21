/**
 * Saved filters: a search one account named — "my open art tasks" — and keeps,
 * per list. The query is the page's own JSON; this server stores it and never
 * reads it.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { integerColumn, textColumn, type Row } from "../identity/database.js";
import type { UserRecord } from "../identity/users.js";
import type { TeamSavedFilter } from "../team/protocol.js";
import { each, fitting, inOrder } from "./budget.js";

/** How many filters one account keeps for one list. */
export const FILTERS_PER_SCOPE = 50;
/**
 * How many filters one account keeps over every list.
 *
 * Which list a filter belongs to is a name the page chooses and this server never reads, so fifty
 * to a list was fifty to each of as many lists as anybody cared to name. This is ten full lists.
 */
export const FILTERS_PER_ACCOUNT = 500;

export class FilterRefusal extends Error {
  constructor(
    readonly code: "bad-params" | "not-found" | "conflict",
    message: string,
  ) {
    super(message);
  }
}

function toView(row: Row): TeamSavedFilter {
  return {
    id: textColumn(row, "id"),
    scope: textColumn(row, "scope"),
    name: textColumn(row, "name"),
    query: textColumn(row, "query"),
    createdAt: integerColumn(row, "created_at"),
  };
}

export function listFilters(database: DatabaseSync, owner: UserRecord, scope?: string): TeamSavedFilter[] {
  const [where, values] = scope === undefined ? ["user_id = ?", [owner.id]] : ["user_id = ? AND scope = ?", [owner.id, scope]];
  // Which filters fit is decided from the one saved last (./budget.ts says why any are left
  // out); they are then read out by list and by name as before.
  const newest = database.prepare(`SELECT * FROM saved_filters WHERE ${where} ORDER BY created_at DESC, id`).iterate(...values) as Iterable<Row>;
  const byName = database.prepare(`SELECT id FROM saved_filters WHERE ${where} ORDER BY scope, name`).iterate(...values) as Iterable<Row>;
  return inOrder(
    fitting(each(newest, toView)),
    (filter) => filter.id,
    each(byName, (row) => textColumn(row, "id")),
  );
}

/** Save under a name; a filter of that name for that list is replaced. */
export function saveFilter(
  database: DatabaseSync,
  owner: UserRecord,
  input: { scope: string; name: string; query: string },
  now = Date.now(),
): TeamSavedFilter {
  try {
    JSON.parse(input.query);
  } catch {
    throw new FilterRefusal("bad-params", "query has to be JSON");
  }
  const existing = database
    .prepare("SELECT id FROM saved_filters WHERE user_id = ? AND scope = ? AND name = ?")
    .get(owner.id, input.scope, input.name) as Row | undefined;
  if (existing !== undefined) {
    database.prepare("UPDATE saved_filters SET query = ? WHERE id = ?").run(input.query, textColumn(existing, "id"));
    return toView(database.prepare("SELECT * FROM saved_filters WHERE id = ?").get(textColumn(existing, "id")) as Row);
  }
  const count = database.prepare("SELECT COUNT(*) AS n FROM saved_filters WHERE user_id = ? AND scope = ?").get(owner.id, input.scope) as Row;
  if (integerColumn(count, "n") >= FILTERS_PER_SCOPE) {
    throw new FilterRefusal("conflict", `one list keeps at most ${FILTERS_PER_SCOPE} saved filters`);
  }
  const all = database.prepare("SELECT COUNT(*) AS n FROM saved_filters WHERE user_id = ?").get(owner.id) as Row;
  if (integerColumn(all, "n") >= FILTERS_PER_ACCOUNT) {
    throw new FilterRefusal("conflict", `one account keeps at most ${FILTERS_PER_ACCOUNT} saved filters over all its lists; delete one to save another`);
  }
  const id = randomUUID();
  database
    .prepare("INSERT INTO saved_filters (id, user_id, scope, name, query, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, owner.id, input.scope, input.name, input.query, now);
  return toView(database.prepare("SELECT * FROM saved_filters WHERE id = ?").get(id) as Row);
}

export function deleteFilter(database: DatabaseSync, owner: UserRecord, id: string): void {
  const gone = database.prepare("DELETE FROM saved_filters WHERE id = ? AND user_id = ?").run(id, owner.id);
  if (gone.changes === 0) throw new FilterRefusal("not-found", "there is no saved filter of that id");
}
