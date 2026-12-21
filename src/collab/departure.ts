/**
 * What somebody set up in a project, once they no longer have the place that let them.
 *
 * Four things an account makes in a project go on working by themselves afterwards, and each was
 * checked only when it was made:
 *
 *  - a **share link** opens for whoever holds its token, which is shown once, to its maker, and
 *    may have no expiry and no list of paths;
 *  - a **webhook** of the project posts every event to an address its maker chose;
 *  - an **asset lock** refuses everybody else's edits for up to seven days;
 *  - a **to-do given to them** is told to them, title and body, each time anybody changes it.
 *
 * So an owner taken out of a project, or made an editor, went on reading it through the first
 * two, and the owners who remained held no token to tell them a link was still out.
 *
 * {@link settleDeparture} takes back whatever the account's place no longer covers. It asks what
 * the account is *now* rather than being told what it lost, so it is the same call after any
 * change — a member removed, a role set, an operator demoted, an account disabled or deleted —
 * and calling it when nothing was lost does nothing. A change to the account itself also takes
 * back the webhooks it made for every project, once it is no longer an operator. That is also why it is called from the
 * places the rows are written (src/projects/members.ts, src/identity/users.ts) and not from the
 * methods above them: a road to those rows that nobody remembered would otherwise be a road
 * round this.
 *
 * What is taken back is recorded, one audit row per project, under the account it was taken
 * from. A share link is revoked rather than deleted, so `shares.list` goes on showing the owners
 * who remain that it existed and when it stopped.
 */
import type { DatabaseSync } from "node:sqlite";

import { recordDecision } from "../identity/audit.js";
import { textColumn, type Row } from "../identity/database.js";
import { findUserById, isOperator, type UserRecord } from "../identity/users.js";
import { mayEditArea, projectRole } from "../projects/members.js";
import { findProjectById } from "../projects/registry.js";

/** What one call took back, as counts. */
export interface Departure {
  /** Share links that no longer open. */
  readonly shares: number;
  /** Webhooks of a project that no longer exist. */
  readonly webhooks: number;
  /** Assets nobody holds any more. */
  readonly locks: number;
  /** To-dos that are no longer given to the account. */
  readonly assignments: number;
}

const NOTHING: Departure = { shares: 0, webhooks: 0, locks: 0, assignments: 0 };

/**
 * What an account's place in a project covers now.
 *
 * A disabled account is still a member, and enabling it again restores its place: so it still
 * "sees" the project for the purpose of the to-dos given to it, which nothing can be read
 * through while it cannot sign in. It makes no links, runs no webhooks and holds no assets
 * meanwhile, because those are the three that work without anybody signing in.
 */
function standingOf(
  database: DatabaseSync,
  user: UserRecord | undefined,
  projectId: string,
): { sees: boolean; owns: boolean; holds: boolean; stopped?: string } {
  if (user === undefined || user.deletedAt !== undefined) {
    return { sees: false, owns: false, holds: false, stopped: "account deleted" };
  }
  const role = projectRole(database, projectId, user);
  if (user.disabledAt !== undefined) {
    return { sees: role !== undefined, owns: false, holds: false, stopped: "account disabled" };
  }
  return {
    sees: role !== undefined,
    owns: role === "owner",
    holds: role !== undefined && mayEditArea(database, projectId, user, "assets"),
  };
}

function counted(count: number, one: string, many: string, what: string): string | undefined {
  return count === 0 ? undefined : `${count} ${count === 1 ? one : many} ${what}`;
}

function settleProject(database: DatabaseSync, user: UserRecord | undefined, userId: string, projectId: string, now: number): Departure {
  const standing = standingOf(database, user, projectId);
  let shares = 0;
  let webhooks = 0;
  let locks = 0;
  let assignments = 0;
  if (!standing.owns) {
    // Only the links that still open: one already taken back or run out has nothing left to take.
    shares = Number(
      database
        .prepare(
          `UPDATE share_links SET revoked_at = ? WHERE project_id = ? AND created_by = ? AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .run(now, projectId, userId, now).changes,
    );
    // Its deliveries go with it (ON DELETE CASCADE), so one waiting to be tried again finds nothing to send.
    webhooks = Number(database.prepare("DELETE FROM webhooks WHERE project_id = ? AND created_by = ?").run(projectId, userId).changes);
  }
  if (!standing.holds) {
    locks = Number(database.prepare("DELETE FROM asset_locks WHERE project_id = ? AND holder_id = ?").run(projectId, userId).changes);
  }
  if (!standing.sees) {
    assignments = Number(
      database.prepare("UPDATE todos SET assignee_id = NULL, updated_at = ? WHERE project_id = ? AND assignee_id = ?").run(now, projectId, userId).changes,
    );
  }
  const parts = [
    counted(shares, "share link", "share links", "taken back"),
    counted(webhooks, "webhook", "webhooks", "removed"),
    counted(locks, "asset", "assets", "let go"),
    counted(assignments, "to-do", "to-dos", "no longer theirs"),
  ].filter((part) => part !== undefined);
  if (parts.length > 0) {
    // Why, in the order that explains the most: the account itself, then its place, then its role.
    // An editor whose areas were narrowed loses only the asset it held.
    const why =
      standing.stopped ??
      (!standing.sees ? "no longer in the project" : shares + webhooks > 0 ? "no longer an owner" : "no longer changes its assets");
    recordDecision(database, {
      username: user?.username ?? userId,
      resource: `project:${findProjectById(database, projectId)?.name ?? projectId}`,
      allowed: true,
      detail: `${why}: ${parts.join(", ")}`,
      at: now,
    });
  }
  return { shares, webhooks, locks, assignments };
}

/**
 * The webhooks an account made for every project at once, where it is no longer an operator.
 *
 * Only an operator makes one (`admin.webhooks.create`), and it is told every event of every
 * project. It is the same leak as a project's webhook at a larger size, so it goes the same way.
 */
function settleServerWebhooks(database: DatabaseSync, user: UserRecord | undefined, userId: string, now: number): number {
  const stopped = user === undefined || user.deletedAt !== undefined ? "account deleted" : user.disabledAt !== undefined ? "account disabled" : undefined;
  if (stopped === undefined && user !== undefined && isOperator(user.groups)) return 0;
  const removed = Number(database.prepare("DELETE FROM webhooks WHERE project_id IS NULL AND created_by = ?").run(userId).changes);
  if (removed > 0) {
    recordDecision(database, {
      username: user?.username ?? userId,
      resource: "server:webhooks",
      allowed: true,
      detail: `${stopped ?? "no longer an operator"}: ${counted(removed, "webhook", "webhooks", "removed") ?? ""}`,
      at: now,
    });
  }
  return removed;
}

/** The projects an account has anything of these four in. */
function projectsTouched(database: DatabaseSync, userId: string): string[] {
  const rows = database
    .prepare(
      `SELECT project_id FROM share_links WHERE created_by = ?1 AND revoked_at IS NULL
       UNION SELECT project_id FROM webhooks WHERE created_by = ?1 AND project_id IS NOT NULL
       UNION SELECT project_id FROM asset_locks WHERE holder_id = ?1
       UNION SELECT project_id FROM todos WHERE assignee_id = ?1 AND project_id IS NOT NULL`,
    )
    .all(userId) as Row[];
  return rows.map((row) => textColumn(row, "project_id"));
}

/**
 * Take back what an account set up and its place no longer covers: in one project after its
 * place there changed, or in every project after the account itself did (an operator demoted,
 * an account disabled or deleted). Call it **after** the change is written.
 *
 * Opens no transaction of its own, so it may be called from inside one.
 */
export function settleDeparture(database: DatabaseSync, userId: string, projectId?: string, now = Date.now()): Departure {
  const user = findUserById(database, userId);
  const projects = projectId === undefined ? projectsTouched(database, userId) : [projectId];
  // A change to the account itself is also when it may have stopped being an operator.
  let total = projectId === undefined ? { ...NOTHING, webhooks: settleServerWebhooks(database, user, userId, now) } : NOTHING;
  for (const each of projects) {
    const taken = settleProject(database, user, userId, each, now);
    total = {
      shares: total.shares + taken.shares,
      webhooks: total.webhooks + taken.webhooks,
      locks: total.locks + taken.locks,
      assignments: total.assignments + taken.assignments,
    };
  }
  return total;
}
