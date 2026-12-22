/**
 * Approvals: where each scene and asset of a project stands — still a draft,
 * waiting on a reviewer, approved, or sent back with a reason. Team's own
 * record only (D1): approving a scene never touches the project's files, and
 * the target (`scene:{id}`, `asset:{id}`) is a string this server never reads.
 *
 * Editors move their work to draft or pending; reviewers and owners give the
 * verdict, and a verdict of `changes` carries its reason. Every move is kept.
 */
import type { DatabaseSync } from "node:sqlite";

import { integerColumn, optionalTextColumn, textColumn, type Row } from "../identity/database.js";
import { findUserById, type UserRecord } from "../identity/users.js";
import { listProjectMembers, maySeeProject, projectRole } from "../projects/members.js";
import { TEAM_APPROVAL_STATUSES, type TeamApproval, type TeamApprovalStatus } from "../team/protocol.js";
import { each, fitting } from "./budget.js";

export const APPROVAL_STATUSES: readonly TeamApprovalStatus[] = TEAM_APPROVAL_STATUSES;
/**
 * How many scenes and assets one project keeps a standing for.
 *
 * A target is a string this server never reads, so nothing but a count stops a member from
 * moving `scene:1`, `scene:2` and on for ever, each with a note. Twenty thousand is the figure a
 * project's overlay is held to, and it is several times the scenes and assets of a long game.
 */
export const PROJECT_APPROVALS_LIMIT = 20_000;
/**
 * How many moves one project keeps the record of, over all its targets.
 *
 * Every move is kept, which is what the history is for, so the bound cannot be to forget the
 * oldest: somebody who wanted a verdict gone would only have to move the target back and forth
 * until it was. A project that reaches this has had every one of twenty thousand targets moved
 * ten times.
 */
export const PROJECT_APPROVAL_HISTORY_LIMIT = 200_000;
/** How many of one target's moves `approvals.history` reads: the latest of them. */
const HISTORY_READ = 500;
const TARGET = /^(scene|asset):[^\s]{1,200}$/u;

export interface ApprovalRecord {
  readonly projectId: string;
  readonly target: string;
  readonly status: TeamApprovalStatus;
  readonly byId: string | undefined;
  readonly note: string | undefined;
  readonly at: number;
}

export class ApprovalRefusal extends Error {
  constructor(
    readonly code: "bad-params" | "refused" | "not-found",
    message: string,
  ) {
    super(message);
  }
}

function toRecord(row: Row): ApprovalRecord {
  const status = textColumn(row, "status");
  return {
    projectId: textColumn(row, "project_id"),
    target: textColumn(row, "target"),
    // Unknown reads as a draft: a status a newer Team wrote approves nothing here.
    status: (APPROVAL_STATUSES as readonly string[]).includes(status) ? (status as TeamApprovalStatus) : "draft",
    byId: optionalTextColumn(row, "by_id"),
    note: optionalTextColumn(row, "note"),
    at: integerColumn(row, "at"),
  };
}

export function approvalView(database: DatabaseSync, approval: ApprovalRecord): TeamApproval {
  const by = approval.byId === undefined ? undefined : findUserById(database, approval.byId)?.username;
  return {
    project: approval.projectId,
    target: approval.target,
    status: approval.status,
    ...(by === undefined ? {} : { by }),
    ...(approval.note === undefined ? {} : { note: approval.note }),
    at: approval.at,
  };
}

export function isApprovalTarget(target: string): boolean {
  return TARGET.test(target);
}

export function listApprovals(database: DatabaseSync, viewer: UserRecord, projectId: string): ApprovalRecord[] {
  if (!maySeeProject(database, projectId, viewer)) throw new ApprovalRefusal("not-found", "there is no project of that id on this server");
  // Cut at what one answer carries, latest move first: see ./budget.ts.
  const rows = database.prepare("SELECT * FROM approvals WHERE project_id = ? ORDER BY at DESC, target LIMIT 5000").iterate(projectId) as Iterable<Row>;
  return fitting(each(rows, toRecord));
}

export function approvalHistory(database: DatabaseSync, viewer: UserRecord, projectId: string, target: string): ApprovalRecord[] {
  if (!maySeeProject(database, projectId, viewer)) throw new ApprovalRefusal("not-found", "there is no project of that id on this server");
  // The latest moves that fit, read out oldest first as a history is. It used to be the first
  // five hundred, so a target moved more often than that showed everything but where it stands.
  const rows = database
    .prepare("SELECT * FROM approval_history WHERE project_id = ? AND target = ? ORDER BY id DESC LIMIT ?")
    .iterate(projectId, target, HISTORY_READ) as Iterable<Row>;
  return fitting(each(rows, toRecord)).reverse();
}

/**
 * Who a move is news to. A piece put up for review waits on everybody who may
 * decide, and a verdict is for whoever last put it up; going back to draft is
 * nobody's.
 */
export function approvalAudience(database: DatabaseSync, approval: ApprovalRecord): string[] {
  if (approval.status === "pending") {
    return listProjectMembers(database, approval.projectId)
      .filter((member) => member.role === "owner" || member.role === "reviewer")
      .map((member) => member.userId);
  }
  if (approval.status === "draft") return [];
  const asked = database
    .prepare("SELECT by_id FROM approval_history WHERE project_id = ? AND target = ? AND status = 'pending' ORDER BY id DESC LIMIT 1")
    .get(approval.projectId, approval.target) as Row | undefined;
  const by = asked === undefined ? undefined : optionalTextColumn(asked, "by_id");
  return by === undefined ? [] : [by];
}

/** Where a target stands now, or undefined for one never moved. */
export function approvalStatus(database: DatabaseSync, projectId: string, target: string): TeamApprovalStatus | undefined {
  const row = database.prepare("SELECT * FROM approvals WHERE project_id = ? AND target = ?").get(projectId, target);
  return row === undefined ? undefined : toRecord(row as Row).status;
}

/**
 * Move one target. Editors and owners may put it back to draft or ask for
 * review; reviewers and owners decide. Sending it back needs a reason.
 */
export function setApproval(
  database: DatabaseSync,
  actor: UserRecord,
  input: { projectId: string; target: string; status: TeamApprovalStatus; note?: string },
  now = Date.now(),
): ApprovalRecord {
  const role = projectRole(database, input.projectId, actor);
  if (role === undefined) throw new ApprovalRefusal("not-found", "there is no project of that id on this server");
  if (!isApprovalTarget(input.target)) throw new ApprovalRefusal("bad-params", "target has to be scene:{id} or asset:{id}");
  const verdict = input.status === "approved" || input.status === "changes";
  if (verdict ? role !== "owner" && role !== "reviewer" : role !== "owner" && role !== "editor") {
    throw new ApprovalRefusal(
      "refused",
      verdict ? "reviewers and owners approve or send back" : "editors and owners mark their work as a draft or ask for review",
    );
  }
  const note = input.note?.trim() || undefined;
  if (input.status === "changes" && note === undefined) {
    throw new ApprovalRefusal("bad-params", "sending it back needs a reason");
  }
  const counted = (sql: string, ...values: string[]): number => integerColumn(database.prepare(sql).get(...values) as Row, "n");
  // A target the project already has goes on being moved however many there are.
  const known = database.prepare("SELECT 1 FROM approvals WHERE project_id = ? AND target = ?").get(input.projectId, input.target) !== undefined;
  if (!known && counted("SELECT COUNT(*) AS n FROM approvals WHERE project_id = ?", input.projectId) >= PROJECT_APPROVALS_LIMIT) {
    throw new ApprovalRefusal("refused", `a project keeps where at most ${PROJECT_APPROVALS_LIMIT} scenes and assets stand, and this one is not among them`);
  }
  if (counted("SELECT COUNT(*) AS n FROM approval_history WHERE project_id = ?", input.projectId) >= PROJECT_APPROVAL_HISTORY_LIMIT) {
    throw new ApprovalRefusal(
      "refused",
      `a project keeps the record of at most ${PROJECT_APPROVAL_HISTORY_LIMIT} moves, and this project has made them; an operator of this server can make room`,
    );
  }
  database
    .prepare(
      `INSERT INTO approvals (project_id, target, status, by_id, note, at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, target) DO UPDATE SET status = excluded.status, by_id = excluded.by_id,
         note = excluded.note, at = excluded.at`,
    )
    .run(input.projectId, input.target, input.status, actor.id, note ?? null, now);
  database
    .prepare("INSERT INTO approval_history (project_id, target, status, by_id, note, at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(input.projectId, input.target, input.status, actor.id, note ?? null, now);
  return toRecord(database.prepare("SELECT * FROM approvals WHERE project_id = ? AND target = ?").get(input.projectId, input.target) as Row);
}
