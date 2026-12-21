/**
 * To-dos: an owner's list, optionally assigned, optionally a project's.
 *
 * Visibility is the server's to enforce, not the page's to hide: a private
 * to-do is answered to its owner and nobody else — not to the assignee, which
 * is why a private to-do cannot have one — and a project to-do to the members
 * of its project. An anchor (`document` / `element` / `revision`) is carried
 * in the same terms a thread's is, and never parsed.
 *
 * **A to-do shown to a project is the project's.** Whoever made it and whoever
 * it was given to read it, hear about it and change it as members of that
 * project, and not otherwise: once they have no role there it is, to them, not
 * there, like everything else about a project they are not in. Its owners go on
 * writing in it after its maker has gone, so "I made this" cannot be a way back
 * to what they wrote.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { integerColumn, optionalIntegerColumn, optionalTextColumn, textColumn, type Row } from "../identity/database.js";
import { findUserById, type UserRecord } from "../identity/users.js";
import { maySeeProject, projectRole, visibleProjectIds } from "../projects/members.js";
import type { TeamTodo, TeamTodoKind, TeamTodoPriority, TeamTodoStatus, TeamTodoVisibility } from "../team/protocol.js";
import { each, fitting } from "./budget.js";
import { isStorableMoment, NOT_A_MOMENT } from "./moments.js";

export const TODO_STATUSES: readonly TeamTodoStatus[] = ["open", "doing", "done"];
export const TODO_VISIBILITIES: readonly TeamTodoVisibility[] = ["private", "project"];
export const TODO_KINDS: readonly TeamTodoKind[] = ["task", "asset", "translation", "voice"];
export const TODO_PRIORITIES: readonly TeamTodoPriority[] = [0, 1, 2, 3];

/** One to-do as stored, with ids rather than usernames. */
export interface TodoRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly assigneeId: string | undefined;
  readonly projectId: string | undefined;
  readonly document: string | undefined;
  readonly element: string | undefined;
  readonly revision: string | undefined;
  readonly title: string;
  readonly body: string | undefined;
  readonly status: TeamTodoStatus;
  readonly visibility: TeamTodoVisibility;
  readonly dueAt: number | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly doneAt: number | undefined;
  /** The revision that finished it, where one did. */
  readonly doneRevision: string | undefined;
  readonly kind: TeamTodoKind;
  readonly locale: string | undefined;
  readonly asset: string | undefined;
  readonly labels: readonly string[];
  /** The milestone of its project it counts toward. */
  readonly milestoneId: string | undefined;
  readonly priority: TeamTodoPriority;
}

/** Why a to-do could not be written, in the caller's terms. */
export class TodoRefusal extends Error {
  constructor(
    readonly code: "bad-params" | "refused" | "not-found",
    message: string,
  ) {
    super(message);
  }
}

function readLabels(text: string | undefined): readonly string[] {
  if (text === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter((label): label is string => typeof label === "string") : [];
  } catch {
    return [];
  }
}

function writeLabels(labels: readonly string[] | undefined): string | null {
  return labels === undefined || labels.length === 0 ? null : JSON.stringify(labels);
}

function toRecord(row: Row): TodoRecord {
  const status = textColumn(row, "status");
  const visibility = textColumn(row, "visibility");
  return {
    id: textColumn(row, "id"),
    ownerId: textColumn(row, "owner_id"),
    assigneeId: optionalTextColumn(row, "assignee_id"),
    projectId: optionalTextColumn(row, "project_id"),
    document: optionalTextColumn(row, "document"),
    element: optionalTextColumn(row, "element"),
    revision: optionalTextColumn(row, "revision"),
    title: textColumn(row, "title"),
    body: optionalTextColumn(row, "body"),
    status: (TODO_STATUSES as readonly string[]).includes(status) ? (status as TeamTodoStatus) : "open",
    // Unknown reads as the narrower one: a row written by a newer Team must not show more.
    visibility: visibility === "project" ? "project" : "private",
    dueAt: optionalIntegerColumn(row, "due_at"),
    createdAt: integerColumn(row, "created_at"),
    updatedAt: integerColumn(row, "updated_at"),
    doneAt: optionalIntegerColumn(row, "done_at"),
    doneRevision: optionalTextColumn(row, "done_revision"),
    // Unknown reads as a plain task: a kind written by a newer Team is still a to-do.
    kind: (TODO_KINDS as readonly string[]).includes(textColumn(row, "kind")) ? (textColumn(row, "kind") as TeamTodoKind) : "task",
    locale: optionalTextColumn(row, "locale"),
    asset: optionalTextColumn(row, "asset"),
    labels: readLabels(optionalTextColumn(row, "labels")),
    milestoneId: optionalTextColumn(row, "milestone_id"),
    // Out of range reads as none: a priority written by a newer Team still leaves a to-do.
    priority: (TODO_PRIORITIES as readonly number[]).includes(optionalIntegerColumn(row, "priority") ?? 0)
      ? ((optionalIntegerColumn(row, "priority") ?? 0) as TeamTodoPriority)
      : 0,
  };
}

export function findTodo(database: DatabaseSync, id: string): TodoRecord | undefined {
  const row = database.prepare("SELECT * FROM todos WHERE id = ?").get(id);
  return row === undefined ? undefined : toRecord(row as Row);
}

/**
 * Whether a viewer may see a to-do at all: their own private one, or one shown to a project they
 * can see. Having made a project's to-do, or having been given it, is not a way to see it from
 * outside the project.
 */
export function maySeeTodo(database: DatabaseSync, todo: TodoRecord, viewer: UserRecord): boolean {
  if (todo.visibility === "private") return todo.ownerId === viewer.id;
  return todo.projectId !== undefined && maySeeProject(database, todo.projectId, viewer);
}

/**
 * The accounts whose own to-do topic a change is told on: the owner, and the
 * assignee of a project to-do. A project to-do is also told on the project's
 * topic, which only its members can hold.
 */
export function todoAccounts(todo: TodoRecord): Set<string> {
  const accounts = new Set([todo.ownerId]);
  if (todo.visibility === "project" && todo.assigneeId !== undefined) accounts.add(todo.assigneeId);
  return accounts;
}

export function todoView(database: DatabaseSync, todo: TodoRecord): TeamTodo {
  const owner = findUserById(database, todo.ownerId);
  const assignee = todo.assigneeId === undefined ? undefined : findUserById(database, todo.assigneeId);
  return {
    id: todo.id,
    owner: owner?.username ?? "?",
    ...(assignee === undefined ? {} : { assignee: assignee.username }),
    ...(todo.projectId === undefined ? {} : { project: todo.projectId }),
    ...(todo.document !== undefined && todo.element !== undefined
      ? { anchor: { document: todo.document, element: todo.element, ...(todo.revision === undefined ? {} : { revision: todo.revision }) } }
      : {}),
    title: todo.title,
    ...(todo.body === undefined ? {} : { body: todo.body }),
    status: todo.status,
    visibility: todo.visibility,
    ...(todo.dueAt === undefined ? {} : { dueAt: todo.dueAt }),
    createdAt: todo.createdAt,
    updatedAt: todo.updatedAt,
    ...(todo.doneAt === undefined ? {} : { doneAt: todo.doneAt }),
    ...(todo.doneRevision === undefined ? {} : { doneRevision: todo.doneRevision }),
    kind: todo.kind,
    ...(todo.locale === undefined ? {} : { locale: todo.locale }),
    ...(todo.asset === undefined ? {} : { asset: todo.asset }),
    ...(todo.labels.length === 0 ? {} : { labels: todo.labels }),
    ...(todo.milestoneId === undefined ? {} : { milestone: todo.milestoneId }),
    ...(todo.priority === 0 ? {} : { priority: todo.priority }),
  };
}

export interface TodoInput {
  readonly title?: string;
  readonly body?: string | null;
  readonly projectId?: string | null;
  readonly assigneeId?: string | null;
  readonly visibility?: TeamTodoVisibility;
  readonly status?: TeamTodoStatus;
  readonly dueAt?: number | null;
  readonly anchor?: { document: string; element: string; revision?: string } | null;
  /** The revision that finishes it. Only with `status: "done"`, and only on a project's to-do. */
  readonly doneRevision?: string;
  readonly kind?: TeamTodoKind;
  readonly locale?: string | null;
  /** The asset that answered an asset request. */
  readonly asset?: string | null;
  readonly labels?: readonly string[];
  /** The milestone it counts toward, of the same project; `null` takes it off. */
  readonly milestoneId?: string | null;
  readonly priority?: TeamTodoPriority;
}

/** Said to somebody who made a project's to-do and has since been made a viewer of the project. */
const VIEWERS_DO_NOT_CHANGE = "a viewer reads this project and does not change the to-dos it sees";

/**
 * Refuse a viewer showing a to-do to a project. A viewer reads a project and
 * does not write in it - no comments, no chat, no reviews - and a to-do the
 * whole project sees, perhaps given to somebody, is writing in it. A private
 * to-do in the project stays theirs to keep, and one given to them they may
 * still move along.
 */
function refuseViewerShowing(database: DatabaseSync, actor: UserRecord, projectId: string | undefined): void {
  if (projectId !== undefined && projectRole(database, projectId, actor) === "viewer") {
    throw new TodoRefusal("refused", "a viewer reads this project and does not show to-dos to it; keep it private");
  }
}

/** Refuse a due date no read could hand back (see ./moments.ts). Absent and `null` are both no date. */
function checkDue(dueAt: number | null | undefined): void {
  if (dueAt !== undefined && dueAt !== null && !isStorableMoment(dueAt)) {
    throw new TodoRefusal("bad-params", `dueAt ${NOT_A_MOMENT}, or null`);
  }
}

/** Check that a to-do's shape holds together, for the caller making it so. */
function checkShape(
  database: DatabaseSync,
  actor: UserRecord,
  shape: {
    projectId: string | undefined;
    assigneeId: string | undefined;
    visibility: TeamTodoVisibility;
    anchored: boolean;
    kind: TeamTodoKind;
    locale: string | undefined;
    milestoneId?: string | undefined;
  },
): void {
  if (shape.projectId !== undefined && !maySeeProject(database, shape.projectId, actor)) {
    throw new TodoRefusal("not-found", "there is no project of that id on this server");
  }
  if (shape.visibility === "project" && shape.projectId === undefined) {
    throw new TodoRefusal("bad-params", "a to-do shown to a project has to be in one");
  }
  if (shape.kind !== "task" && shape.projectId === undefined) {
    throw new TodoRefusal("bad-params", "an asset, translation or voice to-do belongs to a project");
  }
  if ((shape.kind === "translation" || shape.kind === "voice") && shape.locale === undefined) {
    throw new TodoRefusal("bad-params", "a translation or voice to-do names its locale");
  }
  if (shape.milestoneId !== undefined) {
    const milestone = database.prepare("SELECT project_id FROM milestones WHERE id = ?").get(shape.milestoneId) as Row | undefined;
    if (milestone === undefined || shape.projectId === undefined || textColumn(milestone, "project_id") !== shape.projectId) {
      throw new TodoRefusal("bad-params", "a to-do counts toward a milestone of its own project");
    }
  }
  if (shape.anchored && shape.projectId === undefined) {
    throw new TodoRefusal("bad-params", "an anchored to-do has to be in the project it points into");
  }
  if (shape.assigneeId !== undefined && shape.assigneeId !== actor.id) {
    if (shape.visibility === "private") {
      throw new TodoRefusal("bad-params", "a private to-do cannot be given to somebody else; show it to the project first");
    }
    const assignee = findUserById(database, shape.assigneeId);
    if (assignee === undefined || shape.projectId === undefined || !maySeeProject(database, shape.projectId, assignee)) {
      throw new TodoRefusal("bad-params", "that account is not a member of the project");
    }
  }
}

export function createTodo(database: DatabaseSync, actor: UserRecord, input: TodoInput & { title: string }, now = Date.now()): TodoRecord {
  const projectId = input.projectId ?? undefined;
  const assigneeId = input.assigneeId ?? undefined;
  const visibility = input.visibility ?? "private";
  const anchor = input.anchor ?? undefined;
  if (input.doneRevision !== undefined) {
    throw new TodoRefusal("bad-params", "a to-do is finished by a revision after it is made, with todos.update");
  }
  const kind = input.kind ?? "task";
  const locale = input.locale ?? undefined;
  const milestoneId = input.milestoneId ?? undefined;
  checkDue(input.dueAt);
  checkShape(database, actor, { projectId, assigneeId, visibility, anchored: anchor !== undefined, kind, locale, milestoneId });
  if (visibility === "project") refuseViewerShowing(database, actor, projectId);
  const status = input.status ?? "open";
  const id = randomUUID();
  database
    .prepare(
      `INSERT INTO todos (id, owner_id, assignee_id, project_id, document, element, revision, title, body, status,
                          visibility, due_at, created_at, updated_at, done_at, kind, locale, asset, labels, milestone_id, priority)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      actor.id,
      assigneeId ?? null,
      projectId ?? null,
      anchor?.document ?? null,
      anchor?.element ?? null,
      anchor?.revision ?? null,
      input.title,
      input.body ?? null,
      status,
      visibility,
      input.dueAt ?? null,
      now,
      now,
      status === "done" ? now : null,
      kind,
      locale ?? null,
      input.asset ?? null,
      writeLabels(input.labels),
      milestoneId ?? null,
      input.priority ?? 0,
    );
  return findTodo(database, id) as TodoRecord;
}

/**
 * Change a to-do. Its owner may change anything; its assignee may move its
 * status and nothing else; a project owner may tidy a project to-do as its
 * owner could. Anybody else is refused.
 *
 * "Its owner" is asked of the role they have now. A to-do the project sees is
 * writing in the project, so whoever made one keeps it while they may still
 * write there: made a viewer, they read it like any other, and move it along
 * only if it is given to them.
 */
export function updateTodo(database: DatabaseSync, actor: UserRecord, id: string, input: TodoInput, now = Date.now()): TodoRecord {
  const current = findTodo(database, id);
  if (current === undefined || !maySeeTodo(database, current, actor)) {
    throw new TodoRefusal("not-found", "there is no to-do of that id");
  }
  const role = current.visibility === "project" && current.projectId !== undefined ? projectRole(database, current.projectId, actor) : undefined;
  const reads = role === "viewer";
  const owns = (current.ownerId === actor.id && !reads) || role === "owner";
  // Finishing it in a commit is still only moving its status, so an assignee may say which.
  const onlyStatus = Object.keys(input).every((key) => key === "status" || key === "doneRevision" || key === "asset");
  if (!owns && !(current.assigneeId === actor.id && onlyStatus)) {
    throw new TodoRefusal(
      "refused",
      current.ownerId === actor.id && reads
        ? `${VIEWERS_DO_NOT_CHANGE}; one given to you may still be moved along`
        : "only its owner may change this to-do; its assignee may change its status",
    );
  }
  const next = {
    projectId: input.projectId === undefined ? current.projectId : (input.projectId ?? undefined),
    assigneeId: input.assigneeId === undefined ? stillAssigned(database, current) : (input.assigneeId ?? undefined),
    visibility: input.visibility ?? current.visibility,
    anchor:
      input.anchor === undefined
        ? current.document !== undefined && current.element !== undefined
          ? { document: current.document, element: current.element, ...(current.revision === undefined ? {} : { revision: current.revision }) }
          : undefined
        : (input.anchor ?? undefined),
  };
  const kind = input.kind ?? current.kind;
  const locale = input.locale === undefined ? current.locale : (input.locale ?? undefined);
  // A to-do moved to another project leaves its milestone behind.
  const milestoneId =
    input.milestoneId === undefined ? (next.projectId === current.projectId ? current.milestoneId : undefined) : (input.milestoneId ?? undefined);
  checkDue(input.dueAt);
  checkShape(database, actor, { ...next, anchored: next.anchor !== undefined, kind, locale, milestoneId });
  // Made private, a to-do is its maker's alone again. Somebody else tidying the board may not
  // hand it, and what the project wrote in it, to a maker who is no longer in the project.
  if (current.visibility === "project" && next.visibility === "private" && current.ownerId !== actor.id && current.projectId !== undefined) {
    const maker = findUserById(database, current.ownerId);
    if (maker === undefined || !maySeeProject(database, current.projectId, maker)) {
      throw new TodoRefusal("refused", "whoever made this to-do is no longer in the project, so it cannot be made theirs alone again");
    }
  }
  if (next.visibility === "project" && (current.visibility !== "project" || next.projectId !== current.projectId)) {
    refuseViewerShowing(database, actor, next.projectId);
  }
  const status = input.status ?? current.status;
  const doneAt = status === "done" ? (current.doneAt ?? now) : null;
  if (input.doneRevision !== undefined && (input.status !== "done" || next.projectId === undefined)) {
    throw new TodoRefusal("bad-params", "doneRevision goes with status done, on a project's to-do");
  }
  // Kept while it stays done; a to-do opened again was not finished by anything.
  const doneRevision = status === "done" ? (input.doneRevision ?? current.doneRevision) : undefined;
  database
    .prepare(
      `UPDATE todos SET assignee_id = ?, project_id = ?, document = ?, element = ?, revision = ?, title = ?, body = ?,
                        status = ?, visibility = ?, due_at = ?, updated_at = ?, done_at = ?, done_revision = ?,
                        kind = ?, locale = ?, asset = ?, labels = ?, milestone_id = ?, priority = ? WHERE id = ?`,
    )
    .run(
      next.assigneeId ?? null,
      next.projectId ?? null,
      next.anchor?.document ?? null,
      next.anchor?.element ?? null,
      next.anchor?.revision ?? null,
      input.title ?? current.title,
      input.body === undefined ? (current.body ?? null) : input.body,
      status,
      next.visibility,
      input.dueAt === undefined ? (current.dueAt ?? null) : input.dueAt,
      now,
      doneAt,
      doneRevision ?? null,
      kind,
      locale ?? null,
      input.asset === undefined ? (current.asset ?? null) : input.asset,
      input.labels === undefined ? writeLabels(current.labels) : writeLabels(input.labels),
      milestoneId ?? null,
      input.priority ?? current.priority,
      id,
    );
  return findTodo(database, id) as TodoRecord;
}

/**
 * Who a to-do is still given to: its assignee, unless they have left its project since. An edit
 * lets go of somebody who is no longer there rather than being refused on their account.
 */
function stillAssigned(database: DatabaseSync, todo: TodoRecord): string | undefined {
  if (todo.assigneeId === undefined || todo.projectId === undefined) return todo.assigneeId;
  const assignee = findUserById(database, todo.assigneeId);
  return assignee !== undefined && maySeeProject(database, todo.projectId, assignee) ? todo.assigneeId : undefined;
}

export function deleteTodo(database: DatabaseSync, actor: UserRecord, id: string): TodoRecord | undefined {
  const current = findTodo(database, id);
  if (current === undefined || !maySeeTodo(database, current, actor)) return undefined;
  if (current.ownerId !== actor.id) {
    throw new TodoRefusal("refused", "only its owner may delete this to-do");
  }
  // Taking it off the project's board is changing the board, which a viewer does not do.
  if (current.visibility === "project" && current.projectId !== undefined && projectRole(database, current.projectId, actor) === "viewer") {
    throw new TodoRefusal("refused", `${VIEWERS_DO_NOT_CHANGE}, or take one off it`);
  }
  database.prepare("DELETE FROM todos WHERE id = ?").run(id);
  return current;
}

/** The to-dos a viewer may see: their own (owned or assigned), or one project's. */
export function listTodos(
  database: DatabaseSync,
  viewer: UserRecord,
  query: { projectId?: string; includeDone: boolean },
): TodoRecord[] {
  const done = query.includeDone ? "" : " AND status != 'done'";
  // Open before done, due soonest, changed last: the order a board is read in is also the order
  // to cut it in, and ./budget.ts says why it is cut.
  if (query.projectId !== undefined) {
    if (!maySeeProject(database, query.projectId, viewer)) return [];
    const rows = database
      .prepare(
        `SELECT * FROM todos WHERE project_id = ? AND (visibility = 'project' OR owner_id = ?)${done}
          ORDER BY status = 'done', COALESCE(due_at, 9e15), updated_at DESC LIMIT 1000`,
      )
      .iterate(query.projectId, viewer.id) as Iterable<Row>;
    return fitting(each(rows, toRecord));
  }
  const visible = visibleProjectIds(database, viewer);
  const rows = database
    .prepare(
      `SELECT * FROM todos WHERE (owner_id = ? OR (assignee_id = ? AND visibility = 'project'))${done}
        ORDER BY status = 'done', COALESCE(due_at, 9e15), updated_at DESC LIMIT 1000`,
    )
    .iterate(viewer.id, viewer.id) as Iterable<Row>;
  return fitting(
    (function* () {
      for (const todo of each(rows, toRecord)) {
        // Their own private ones, and those of projects they can still see: see {@link maySeeTodo}.
        if (todo.visibility === "private" || (todo.projectId !== undefined && visible.has(todo.projectId))) yield todo;
      }
    })(),
  );
}
