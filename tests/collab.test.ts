/**
 * Activity, to-dos, notifications and avatars: who sees what.
 */
import { readdir } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import {
  accountForAuthor,
  activityHeatmap,
  EDIT_STRETCH_MS,
  listActivity,
  recordActivity,
  importMessage,
  recordCommits,
  recordImport,
  revisionAuthor,
  recordEdit,
} from "../src/collab/activity.js";
import { ACCESS_ASKS_PER_ACCOUNT_PER_HOUR, ACCESS_ASKS_PER_HOUR, AccessAskLimiter } from "../src/collab/access.js";
import { createMilestone, listMilestones } from "../src/collab/milestones.js";
import { listNotifications, markRead, mentionsIn, notify } from "../src/collab/notifications.js";
import { createTodo, deleteTodo, findTodo, listTodos, maySeeTodo, TodoRefusal, updateTodo } from "../src/collab/todos.js";
import { identityConfig } from "../src/identity/config.js";
import { migrate, openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { createUser, requireUser } from "../src/identity/users.js";
import { createWebSession, WEB_SESSION_COOKIE } from "../src/identity/websessions.js";
import { removeProjectMember, setProjectMember } from "../src/projects/members.js";
import { createProject, newProjectId } from "../src/projects/registry.js";
import { collabMethods } from "../src/team/methods/collab.js";
import type { MethodContext } from "../src/team/methods.js";
import { TEAM_METHODS } from "../src/team/protocol.js";
import { judgeTopic } from "../src/team/topics.js";
import type { TeamService } from "../src/team/service.js";
import { allowAvatarChange, AVATAR_CHANGES_PER_HOUR } from "../src/web/avatars.js";
import { webHandler } from "../src/web/router.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-collab-");
const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);

const databases: DatabaseSync[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const db of databases.splice(0)) db.close();
});

async function team() {
  const root = await temporaryRoot();
  const database = await openMigratedDatabase(identityLayout(root).databasePath);
  databases.push(database);
  for (const [username, extra] of [
    ["ada", { email: "ada@example.com", displayName: "Ada Lovelace" }],
    ["bob", { displayName: "Bob" }],
    ["nora", { displayName: "Nora" }],
  ] as const) {
    await createUser(database, hasher, { username, password: "a password nobody guesses", ...extra });
  }
  const user = (name: string) => requireUser(database, name);
  const project = createProject(database, { id: newProjectId(), name: "harbour", createdBy: user("ada").id });
  removeProjectMember(database, project.id, user("nora").id);
  return { root, database, user, project };
}

/** What a handler announced, and to whom, where it narrowed that. */
interface Told {
  readonly topic: string;
  readonly payload: unknown;
  readonly audience?: ReadonlySet<string>;
}

function contextFor(database: DatabaseSync, name: string, told: Told[] = []): MethodContext {
  const user = requireUser(database, name);
  return {
    options: { database } as unknown as MethodContext["options"],
    user,
    account: { username: user.username, displayName: user.displayName } as unknown as MethodContext["account"],
    publish: (topic, payload, audience) => told.push({ topic, payload, ...(audience === undefined ? {} : { audience }) }),
    connection: { id: "c", kernel: { agree: () => {}, forget: () => {}, agreed: () => true } },
    presence: {} as MethodContext["presence"],
  };
}

function method(name: string) {
  const found = collabMethods().find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`no method ${name}`);
  return (params: unknown, context: MethodContext) => Promise.resolve().then(() => found.handle(params, context)) as Promise<Record<string, unknown>>;
}

/**
 * The migration that clears the dates an older build stored out of range. Renumber it here when
 * the migration is renumbered: everything from it onwards is replayed below.
 */
const DATE_REPAIR_MIGRATION = 34;

describe("activity", () => {
  it("leaves out the versions a team project's server wrote, which are under the server's own account", async () => {
    const { database, project } = await team();
    const added = recordCommits(database, project.id, [
      { id: "aaaaaaaaaaaa", by: "ada", message: "tidy chapter 3", at: 1 },
      { id: "bbbbbbbbbbbb", by: "ada", message: "Team snapshot at seq 12", at: 2 },
      { id: "cccccccccccc", by: "ada", message: "Demo 1\n\nTeam snapshot at seq 40", at: 3 },
    ]);
    expect(added).toBe(1);
  });

  it("says who a revision is by, never by an account's id", async () => {
    const { database, user, project } = await team();
    const ada = user("ada");
    const bob = user("bob");
    // loreserver writes the id of the account whose token pushed.
    recordCommits(database, project.id, [{ id: "r1", by: ada.id, message: "tidy chapter 3", at: 1 }]);
    expect(revisionAuthor(database, project.id, { id: "r1", by: ada.id, message: "tidy chapter 3" })).toBe("ada");
    // A package is put in under the account the server reads as; it is whoever brought it.
    const message = importMessage("Demo");
    recordCommits(database, project.id, [{ id: "r2", by: ada.id, message, at: 2 }]);
    expect(revisionAuthor(database, project.id, { id: "r2", by: ada.id, message })).toBeUndefined();
    recordImport(database, project.id, bob.id, "r2", "Demo");
    expect(revisionAuthor(database, project.id, { id: "r2", by: ada.id, message })).toBe("bob");
    // An id nobody has any more is left out; a name nobody has is still a name.
    expect(revisionAuthor(database, project.id, { id: "r3", by: "8b33c51b-2eb9-4541-a021-ec3130b44efa" })).toBeUndefined();
    expect(revisionAuthor(database, project.id, { id: "r3", by: "A former member" })).toBe("A former member");
    expect(listActivity(database, ada, { projectId: project.id, limit: 10 }).activity.filter((row) => row.kind === "commit").map((row) => row.account)).toEqual(expect.arrayContaining(["ada", "bob"]));
  });

  it("folds edits into one row per stretch of work", async () => {
    const { database, user, project } = await team();
    const ada = user("ada");
    recordEdit(database, { accountId: ada.id, projectId: project.id, at: 1_000_000 });
    recordEdit(database, { accountId: ada.id, projectId: project.id, at: 1_000_000 + EDIT_STRETCH_MS - 1 });
    recordEdit(database, { accountId: ada.id, projectId: project.id, at: 1_000_000 + 3 * EDIT_STRETCH_MS });
    const page = listActivity(database, ada, { accountId: ada.id, limit: 10 });
    expect(page.activity.map((row) => [row.kind, row.count ?? 1])).toEqual([
      ["edit", 1],
      ["edit", 2],
    ]);
    expect(activityHeatmap(database, ada, { accountId: ada.id, tzOffsetMinutes: 0, days: 365, now: 1_000_000 + 4 * EDIT_STRETCH_MS })
      .reduce((sum, day) => sum + day.count, 0)).toBe(2);
  });

  it("matches a commit author to an account by address, username or a unique name, and keeps the string", async () => {
    const { database, user } = await team();
    expect(accountForAuthor(database, "Somebody <ada@example.com>")?.username).toBe("ada");
    expect(accountForAuthor(database, "bob")?.username).toBe("bob");
    expect(accountForAuthor(database, "Ada Lovelace")?.username).toBe("ada");
    expect(accountForAuthor(database, "A Stranger <x@y.z>")).toBeUndefined();
    void user;
  });

  it("records a revision once however often it is seen", async () => {
    const { database, project } = await team();
    const revisions = [{ id: "r1", at: 1000, by: "ada", message: "first" }];
    expect(recordCommits(database, project.id, revisions)).toBe(1);
    expect(recordCommits(database, project.id, revisions)).toBe(0);
  });

  it("shows a project's activity to its members only, and a private row to its owner only", async () => {
    const { database, user, project } = await team();
    recordActivity(database, { accountId: user("ada").id, projectId: project.id, kind: "thread", ref: "t1", summary: "a thread" });
    recordActivity(database, { accountId: user("ada").id, kind: "todo-done", ref: "x", summary: "secret", private: true });

    expect(listActivity(database, user("ada"), { accountId: user("ada").id, limit: 10 }).activity).toHaveLength(2);
    expect(listActivity(database, user("bob"), { accountId: user("ada").id, limit: 10 }).activity.map((row) => row.kind)).toEqual(["thread"]);
    expect(listActivity(database, user("nora"), { accountId: user("ada").id, limit: 10 }).activity).toEqual([]);
  });

  it("counts a day in the viewer's time zone", async () => {
    const { database, user, project } = await team();
    // 2026-11-13T23:30Z is the 14th in UTC+8.
    const at = Date.UTC(2026, 10, 13, 23, 30);
    recordActivity(database, { accountId: user("ada").id, projectId: project.id, kind: "comment", at });
    const utc = activityHeatmap(database, user("ada"), { accountId: user("ada").id, tzOffsetMinutes: 0, days: 30, now: at + 1000 });
    const east = activityHeatmap(database, user("ada"), { accountId: user("ada").id, tzOffsetMinutes: -480, days: 30, now: at + 1000 });
    expect(utc).toEqual([{ day: "2026-11-13", count: 1 }]);
    expect(east).toEqual([{ day: "2026-11-14", count: 1 }]);
  });
});

describe("how often an account may ask for access", () => {
  const HOUR = 60 * 60_000;

  it("is a few times an hour about one thing, and then a wait that ends", () => {
    const limiter = new AccessAskLimiter();
    for (let asks = 0; asks < ACCESS_ASKS_PER_HOUR; asks += 1) {
      expect(limiter.waitFor("nora", "p1", 1000 + asks)).toBe(0);
      limiter.note("nora", "p1", 1000 + asks);
    }
    // The wait is until the oldest of them is an hour old.
    expect(limiter.waitFor("nora", "p1", 2000)).toBe(HOUR - 1000);
    // About another project, or from another account, nothing has been asked.
    expect(limiter.waitFor("nora", "p2", 2000)).toBe(0);
    expect(limiter.waitFor("omar", "p1", 2000)).toBe(0);
    expect(limiter.waitFor("nora", "p1", 1000 + HOUR)).toBe(0);
  });

  it("is bounded across everything one account asks about, too", () => {
    const limiter = new AccessAskLimiter();
    for (let asks = 0; asks < ACCESS_ASKS_PER_ACCOUNT_PER_HOUR; asks += 1) {
      expect(limiter.waitFor("nora", `p${asks}`, 0)).toBe(0);
      limiter.note("nora", `p${asks}`, 0);
    }
    expect(limiter.waitFor("nora", "one-more", 1)).toBe(HOUR - 1);
    expect(limiter.waitFor("omar", "one-more", 1)).toBe(0);
  });

  it("forgets what is over an hour old, so it holds no more than an hour of asking", () => {
    const limiter = new AccessAskLimiter();
    for (let account = 0; account < 500; account += 1) {
      limiter.note(`a${account}`, "p1", 0);
    }
    expect(limiter.size).toBe(500);
    limiter.note("late", "p1", HOUR + 1);
    expect(limiter.size).toBe(1);
  });
});

describe("to-dos", () => {
  it("keeps a private to-do from everybody but its owner, and refuses to assign one", async () => {
    const { database, user, project } = await team();
    createTodo(database, user("ada"), { title: "my own note" });
    expect(() => createTodo(database, user("ada"), { title: "x", projectId: project.id, assigneeId: user("bob").id })).toThrow(TodoRefusal);
    expect(listTodos(database, user("ada"), { includeDone: false }).map((todo) => todo.title)).toEqual(["my own note"]);
    expect(listTodos(database, user("bob"), { includeDone: false })).toEqual([]);
  });

  it("shows a project to-do to its members, lets the assignee move it, and nothing else", async () => {
    const { database, user, project } = await team();
    const todo = createTodo(database, user("ada"), { title: "draw the harbour", projectId: project.id, visibility: "project", assigneeId: user("bob").id });
    expect(listTodos(database, user("bob"), { projectId: project.id, includeDone: false }).map((t) => t.id)).toEqual([todo.id]);
    expect(listTodos(database, user("bob"), { includeDone: false }).map((t) => t.id)).toEqual([todo.id]);
    expect(listTodos(database, user("nora"), { projectId: project.id, includeDone: false })).toEqual([]);

    expect(updateTodo(database, user("bob"), todo.id, { status: "done" }).doneAt).toBeDefined();
    expect(() => updateTodo(database, user("bob"), todo.id, { title: "renamed" })).toThrow(TodoRefusal);
    expect(() => updateTodo(database, user("nora"), todo.id, { status: "open" })).toThrow(TodoRefusal);
  });

  it("keeps the revision that finished a to-do while it stays done, and lets the assignee name it", async () => {
    const { database, user, project } = await team();
    const todo = createTodo(database, user("ada"), { title: "draw the harbour", projectId: project.id, visibility: "project", assigneeId: user("bob").id });
    expect(() => updateTodo(database, user("bob"), todo.id, { doneRevision: "r9" })).toThrow(TodoRefusal);
    expect(() => updateTodo(database, user("bob"), todo.id, { status: "doing", doneRevision: "r9" })).toThrow(TodoRefusal);

    const done = updateTodo(database, user("bob"), todo.id, { status: "done", doneRevision: "r9" });
    expect(done.doneRevision).toBe("r9");
    expect(updateTodo(database, user("ada"), todo.id, { title: "draw the harbour at night" }).doneRevision).toBe("r9");
    expect(updateTodo(database, user("bob"), todo.id, { status: "open" }).doneRevision).toBeUndefined();

    const mine = createTodo(database, user("ada"), { title: "a note" });
    expect(() => updateTodo(database, user("ada"), mine.id, { status: "done", doneRevision: "r9" })).toThrow(TodoRefusal);
    expect(() => createTodo(database, user("ada"), { title: "x", doneRevision: "r9" })).toThrow(TodoRefusal);
  });

  it("refuses to give a project to-do to somebody outside the project", async () => {
    const { database, user, project } = await team();
    expect(() =>
      createTodo(database, user("ada"), { title: "x", projectId: project.id, visibility: "project", assigneeId: user("nora").id }),
    ).toThrow(TodoRefusal);
  });

  it("keeps a viewer's to-dos private, while letting them move one given to them", async () => {
    const { database, user, project } = await team();
    setProjectMember(database, { projectId: project.id, userId: user("bob").id, role: "viewer" });
    const shown = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as TodoRefusal).code;
      }
      return "allowed";
    };
    expect(shown(() => createTodo(database, user("bob"), { title: "x", projectId: project.id, visibility: "project" }))).toBe("refused");
    expect(shown(() => createTodo(database, user("bob"), { title: "x", projectId: project.id, visibility: "project", assigneeId: user("ada").id }))).toBe("refused");

    const note = createTodo(database, user("bob"), { title: "my note", projectId: project.id });
    expect(note.visibility).toBe("private");
    expect(shown(() => updateTodo(database, user("bob"), note.id, { visibility: "project" }))).toBe("refused");
    expect(updateTodo(database, user("bob"), note.id, { status: "done" }).status).toBe("done");

    const given = createTodo(database, user("ada"), { title: "look at it", projectId: project.id, visibility: "project", assigneeId: user("bob").id });
    expect(updateTodo(database, user("bob"), given.id, { status: "done" }).status).toBe("done");
  });
});

describe("a project's to-do, and its maker who now only reads the project", () => {
  it("is read by them and changed by them no more: not retitled, given away, taken back or deleted", async () => {
    const { database, user, project } = await team();
    const todo = createTodo(database, user("bob"), { title: "draw the harbour", projectId: project.id, visibility: "project" });
    setProjectMember(database, { projectId: project.id, userId: user("bob").id, role: "viewer" });
    const refused = (attempt: () => unknown) => {
      try {
        attempt();
      } catch (error) {
        return (error as TodoRefusal).code;
      }
      return "done";
    };
    expect(refused(() => updateTodo(database, user("bob"), todo.id, { title: "renamed" }))).toBe("refused");
    expect(refused(() => updateTodo(database, user("bob"), todo.id, { assigneeId: user("ada").id }))).toBe("refused");
    expect(refused(() => updateTodo(database, user("bob"), todo.id, { status: "done" }))).toBe("refused");
    expect(refused(() => updateTodo(database, user("bob"), todo.id, { visibility: "private" }))).toBe("refused");
    expect(refused(() => deleteTodo(database, user("bob"), todo.id))).toBe("refused");
    expect(findTodo(database, todo.id)).toMatchObject({ title: "draw the harbour", status: "open", visibility: "project" });
    expect(listTodos(database, user("bob"), { projectId: project.id, includeDone: false }).map((each) => each.id)).toEqual([todo.id]);

    // Given to them, they move it along like any assignee; and an owner of the project tidies it.
    updateTodo(database, user("ada"), todo.id, { assigneeId: user("bob").id });
    expect(updateTodo(database, user("bob"), todo.id, { status: "doing" }).status).toBe("doing");
    expect(refused(() => updateTodo(database, user("bob"), todo.id, { status: "done", title: "and renamed" }))).toBe("refused");

    // As somebody who writes in the project again, it is theirs to change again.
    setProjectMember(database, { projectId: project.id, userId: user("bob").id, role: "reviewer" });
    expect(updateTodo(database, user("bob"), todo.id, { title: "draw the harbour at night" }).title).toBe("draw the harbour at night");
    expect(deleteTodo(database, user("bob"), todo.id)?.id).toBe(todo.id);
  });
});

describe("a project's to-do, and somebody who is no longer in the project", () => {
  /**
   * Bob made a to-do the project sees and was given another; ada, who owns the project, has
   * written in both since. Then bob is taken out. The second is given back to him underneath,
   * as a server upgraded to this build holds it: assignments made before departures were
   * settled are still on their rows.
   */
  async function afterBobLeft() {
    const made = await team();
    const { database, user, project } = made;
    const his = createTodo(database, user("bob"), { title: "bob's idea", projectId: project.id, visibility: "project" });
    const given = createTodo(database, user("ada"), { title: "for bob", projectId: project.id, visibility: "project", assigneeId: user("bob").id });
    const note = createTodo(database, user("bob"), { title: "bob's own note", projectId: project.id });
    updateTodo(database, user("ada"), his.id, { body: "the launch date, which is not public" });
    removeProjectMember(database, project.id, user("bob").id);
    database.prepare("UPDATE todos SET assignee_id = ? WHERE id = ?").run(user("bob").id, given.id);
    return { ...made, his, given, note };
  }

  it("is not read by them: not listed, not seen, whether they made it or were given it", async () => {
    const { database, user, his, given, note } = await afterBobLeft();
    expect(maySeeTodo(database, findTodo(database, his.id)!, user("bob"))).toBe(false);
    expect(maySeeTodo(database, findTodo(database, given.id)!, user("bob"))).toBe(false);
    // What stays his is what was only ever his: a note nobody else could read or write.
    expect(listTodos(database, user("bob"), { includeDone: true }).map((todo) => todo.id)).toEqual([note.id]);
    expect(maySeeTodo(database, findTodo(database, his.id)!, user("ada"))).toBe(true);
  });

  it("is not changed, moved out or deleted by them", async () => {
    const { database, user, his, given } = await afterBobLeft();
    const code = (attempt: () => unknown) => {
      try {
        attempt();
      } catch (error) {
        return (error as TodoRefusal).code;
      }
      return "done";
    };
    // Taking it out of the project would take what ada wrote since with it.
    expect(code(() => updateTodo(database, user("bob"), his.id, { projectId: null, visibility: "private" }))).toBe("not-found");
    expect(code(() => updateTodo(database, user("bob"), his.id, { title: "mine again" }))).toBe("not-found");
    expect(code(() => updateTodo(database, user("bob"), given.id, { status: "done" }))).toBe("not-found");
    expect(deleteTodo(database, user("bob"), his.id)).toBeUndefined();
    expect(findTodo(database, his.id)).toMatchObject({ title: "bob's idea", visibility: "project", body: "the launch date, which is not public" });
    // Nor handed back to them by somebody tidying the board.
    expect(code(() => updateTodo(database, user("ada"), his.id, { visibility: "private" }))).toBe("refused");
    expect(findTodo(database, his.id)?.visibility).toBe("project");
  });

  it("is not told to them when somebody changes it, or when it goes", async () => {
    const { database, user, project, his, given } = await afterBobLeft();
    const told: Told[] = [];
    await method(TEAM_METHODS.todosUpdate)({ todo: his.id, title: "renamed by ada" }, contextFor(database, "ada", told));
    await method(TEAM_METHODS.todosUpdate)({ todo: given.id, body: "more that is not public" }, contextFor(database, "ada", told));
    await method(TEAM_METHODS.todosDelete)({ todo: given.id }, contextFor(database, "ada", told));
    const bobs = `account:${user("bob").id}/todos`;
    expect(told.filter((event) => event.topic === bobs || event.audience?.has(user("bob").id) === true)).toEqual([]);
    // The project still hears, and so does ada on her own topic.
    expect(told.filter((event) => event.topic === `project:${project.id}/todos`)).toHaveLength(3);
    expect(told.some((event) => event.topic === `account:${user("ada").id}/todos`)).toBe(true);
  });

  it("is still told to a member who can no longer see it, as having gone and nothing more", async () => {
    const { database, user, project } = await team();
    const todo = createTodo(database, user("ada"), { title: "for bob", projectId: project.id, visibility: "project", assigneeId: user("bob").id });
    const told: Told[] = [];
    await method(TEAM_METHODS.todosUpdate)({ todo: todo.id, assignee: null, visibility: "private" }, contextFor(database, "ada", told));
    expect(told.filter((event) => event.topic === `account:${user("bob").id}/todos`).map((event) => event.payload)).toEqual([
      { kind: "todo-removed", todo: todo.id },
    ]);
  });
});

describe("a to-do's due date", () => {
  it("is a whole number of milliseconds a date can hold, and anything else is refused before it is stored", async () => {
    const { database, user, project } = await team();
    const create = method(TEAM_METHODS.todosCreate);
    const update = method(TEAM_METHODS.todosUpdate);
    const kept = createTodo(database, user("ada"), { title: "kept", projectId: project.id, visibility: "project", dueAt: 8.64e15 });
    for (const dueAt of [-1e16, 1e16, 2 ** 53, 8.64e15 + 2, 1.5, Number.MAX_VALUE]) {
      await expect(create({ title: "x", dueAt }, contextFor(database, "ada"))).rejects.toMatchObject({ code: "bad-params" });
      await expect(update({ todo: kept.id, dueAt }, contextFor(database, "ada"))).rejects.toMatchObject({ code: "bad-params" });
      // And underneath, for a caller that is not a session: a template being applied, a test.
      expect(() => createTodo(database, user("ada"), { title: "x", dueAt })).toThrow(TodoRefusal);
      expect(() => updateTodo(database, user("ada"), kept.id, { dueAt })).toThrow(TodoRefusal);
    }
    // Nothing was written on the way to being refused, and the list every member reads still reads.
    expect(listTodos(database, user("bob"), { projectId: project.id, includeDone: true }).map((todo) => [todo.title, todo.dueAt])).toEqual([
      ["kept", 8.64e15],
    ]);
    const made = await create({ title: "before the epoch", dueAt: -86_400_000 }, contextFor(database, "ada"));
    expect(made["todo"]).toMatchObject({ dueAt: -86_400_000 });
    expect((await update({ todo: kept.id, dueAt: null }, contextFor(database, "ada")))["todo"]).not.toHaveProperty("dueAt");
  });

  it("is cleared by a migration where an older build stored one no read can hand back", async () => {
    const { database, user, project } = await team();
    const todo = createTodo(database, user("ada"), { title: "poisoned", projectId: project.id, visibility: "project", dueAt: 5 });
    const fine = createTodo(database, user("ada"), { title: "fine", projectId: project.id, visibility: "project", dueAt: 7 });
    const milestone = createMilestone(database, user("ada"), { projectId: project.id, name: "Demo", revision: "r1", dueAt: 9 });
    createMilestone(database, user("ada"), { projectId: project.id, name: "Fest", revision: "r2", dueAt: 11 });
    // As `todos.create {dueAt: -1e16}` left it before the check: the column takes it, and no read gives it back.
    database.prepare("UPDATE todos SET due_at = ? WHERE id = ?").run(-1e16, todo.id);
    database.prepare("UPDATE milestones SET due_at = ? WHERE id = ?").run(1e16, milestone.id);
    expect(() => listTodos(database, user("bob"), { projectId: project.id, includeDone: true })).toThrow(/too large/);
    expect(() => listMilestones(database, user("bob"), project.id)).toThrow(/too large/);
    expect(() => updateTodo(database, user("ada"), todo.id, { dueAt: null })).toThrow(/too large/);

    database.prepare("DELETE FROM schema_version WHERE version >= ?").run(DATE_REPAIR_MIGRATION);
    migrate(database);

    expect(new Map(listTodos(database, user("bob"), { projectId: project.id, includeDone: true }).map((each) => [each.id, each.dueAt]))).toEqual(
      new Map([
        [todo.id, undefined],
        [fine.id, 7],
      ]),
    );
    expect(new Map(listMilestones(database, user("bob"), project.id).map((each) => [each.name, each.dueAt]))).toEqual(
      new Map([
        ["Demo", undefined],
        ["Fest", 11],
      ]),
    );
  });
});

describe("notifications", () => {
  it("finds mentions, not addresses", () => {
    expect(mentionsIn("@bob look at this, and cc @ada. mail ada@example.com")).toEqual(["bob", "ada"]);
  });

  it("tells nobody about a project they cannot see, and nobody about their own act", async () => {
    const { database, user, project } = await team();
    const written = notify(database, [user("bob").id, user("nora").id, user("ada").id], {
      kind: "mention",
      projectId: project.id,
      ref: "t1",
      actorId: user("ada").id,
      summary: "@bob @nora",
    });
    expect([...written.keys()]).toEqual([user("bob").id]);
    expect(listNotifications(database, user("bob").id, { unreadOnly: true, limit: 10 }).unread).toBe(1);
    expect(markRead(database, user("bob").id, "all")).toBe(1);
    expect(listNotifications(database, user("bob").id, { unreadOnly: true, limit: 10 }).notifications).toEqual([]);
  });
});

describe("an account's own topics", () => {
  it("are held by that account alone", async () => {
    const { database, user } = await team();
    expect(judgeTopic(database, user("ada"), `account:${user("ada").id}/notifications`).kind).toBe("allowed");
    expect(judgeTopic(database, user("bob"), `account:${user("ada").id}/notifications`).kind).toBe("unknown");
    expect(judgeTopic(database, user("ada"), `account:${user("ada").id}/secrets`).kind).toBe("unknown");
  });
});

describe("avatars", () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

  async function serve() {
    const context = await team();
    const keys = await KeyStore.open(identityLayout(context.root).keysDir);
    const service: TeamService = { database: context.database, keys, config: identityConfig({}), root: context.root, dataPort: 1, healthPort: 1 };
    const server = createServer(webHandler(() => ({}) as never, { console: { service } }));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const cookie = `${WEB_SESSION_COOKIE}=${createWebSession(context.database, context.user("ada")).cookie}`;
    const ask = (method: string, path: string, headers: Record<string, string>, body?: Buffer) =>
      new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
        const call = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
        });
        call.on("error", reject);
        call.end(body);
      });
    return { ...context, ask, cookie, origin: `http://127.0.0.1:${port}` };
  }

  it("takes a real image from this server's page, and serves it content-addressed", async () => {
    const t = await serve();
    const put = await t.ask("PUT", "/api/console/v1/avatar", { cookie: t.cookie, origin: t.origin, "content-type": "image/png" }, PNG);
    expect(put.status).toBe(200);
    const url = JSON.parse(put.body.toString()).avatarUrl as string;
    expect(url).toMatch(/^\/api\/team\/v1\/avatars\/ada\/[0-9a-f]{64}\.png$/);

    const got = await t.ask("GET", url, { cookie: t.cookie });
    expect(got.status).toBe(200);
    expect(got.headers["content-type"]).toBe("image/png");
    expect(got.headers["cache-control"]).toContain("immutable");
    expect((await t.ask("GET", url, {})).status).toBe(401);
  });

  it("refuses what is not an image, what is too big, and a request from elsewhere", async () => {
    const t = await serve();
    const headers = { cookie: t.cookie, origin: t.origin };
    expect((await t.ask("PUT", "/api/console/v1/avatar", headers, Buffer.from("<svg onload=x>"))).status).toBe(415);
    // Refused before the body is read: the answer is a 413, or - when the server closes the
    // connection while this client is still writing - the write failing. Either way nothing is kept.
    const big = await t.ask("PUT", "/api/console/v1/avatar", headers, Buffer.alloc(600 * 1024)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EPIPE" || error.code === "ECONNRESET") return { status: 413, headers: {}, body: Buffer.alloc(0) };
      throw error;
    });
    expect(big.status).toBe(413);
    expect(t.database.prepare("SELECT avatar FROM users WHERE username = 'ada'").get()).toEqual({ avatar: null });
    expect((await t.ask("PUT", "/api/console/v1/avatar", { cookie: t.cookie, origin: "https://evil.example" }, PNG)).status).toBe(403);
  });

  /** A picture that is its own: the same header, and a body no other has. */
  const picture = (seed: number) => Buffer.concat([PNG, Buffer.from(`picture ${seed}`)]);
  /** The files kept under avatars/, which is every picture this server is holding for anybody. */
  const kept = async (root: string) => (await readdir(join(root, "avatars")).catch(() => [] as string[])).sort();
  const fileOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

  it("keeps the picture an account has, and not the ones it had", async () => {
    // Each was a file of up to half a megabyte, named by its digest, and each stayed for ever: an
    // account changing its picture in a loop was an account filling the disk.
    const t = await serve();
    const headers = { cookie: t.cookie, origin: t.origin };
    const first = JSON.parse((await t.ask("PUT", "/api/console/v1/avatar", headers, picture(1))).body.toString()).avatarUrl as string;
    expect(await kept(t.root)).toEqual([fileOf(first)]);

    const second = JSON.parse((await t.ask("PUT", "/api/console/v1/avatar", headers, picture(2))).body.toString()).avatarUrl as string;

    expect(await kept(t.root)).toEqual([fileOf(second)]);
    expect((await t.ask("GET", second, { cookie: t.cookie })).status).toBe(200);
  });

  it("keeps a picture that is sent again as the picture it is", async () => {
    const t = await serve();
    const headers = { cookie: t.cookie, origin: t.origin };
    await t.ask("PUT", "/api/console/v1/avatar", headers, picture(1));
    const again = JSON.parse((await t.ask("PUT", "/api/console/v1/avatar", headers, picture(1))).body.toString()).avatarUrl as string;

    expect(await kept(t.root)).toEqual([fileOf(again)]);
    expect((await t.ask("GET", again, { cookie: t.cookie })).status).toBe(200);
  });

  it("removes the file when a picture is taken away", async () => {
    const t = await serve();
    const headers = { cookie: t.cookie, origin: t.origin };
    await t.ask("PUT", "/api/console/v1/avatar", headers, picture(1));

    expect((await t.ask("DELETE", "/api/console/v1/avatar", headers)).status).toBe(200);

    expect(await kept(t.root)).toEqual([]);
    expect(t.database.prepare("SELECT avatar FROM users WHERE username = 'ada'").get()).toEqual({ avatar: null });
  });

  it("leaves a file that another account still has as its picture", async () => {
    // A file is named by what is in it, so two accounts with one picture have one file between them.
    const t = await serve();
    const ada = { cookie: t.cookie, origin: t.origin };
    const bob = { cookie: `${WEB_SESSION_COOKIE}=${createWebSession(t.database, t.user("bob")).cookie}`, origin: t.origin };
    await t.ask("PUT", "/api/console/v1/avatar", ada, picture(1));
    const bobs = JSON.parse((await t.ask("PUT", "/api/console/v1/avatar", bob, picture(1))).body.toString()).avatarUrl as string;

    const adas = JSON.parse((await t.ask("PUT", "/api/console/v1/avatar", ada, picture(2))).body.toString()).avatarUrl as string;
    expect(await kept(t.root)).toEqual([fileOf(bobs), fileOf(adas)].sort());
    expect((await t.ask("GET", bobs, { cookie: t.cookie })).status).toBe(200);

    // And it goes with the last account that had it.
    expect((await t.ask("DELETE", "/api/console/v1/avatar", bob)).status).toBe(200);
    expect(await kept(t.root)).toEqual([fileOf(adas)]);
  });

  it("holds one file for an account however many pictures arrive at once", async () => {
    const t = await serve();
    const headers = { cookie: t.cookie, origin: t.origin };
    const answers = await Promise.all([1, 2, 3, 4, 5, 6].map((seed) => t.ask("PUT", "/api/console/v1/avatar", headers, picture(seed))));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200, 200]);

    const { avatar } = t.database.prepare("SELECT avatar FROM users WHERE username = 'ada'").get() as { avatar: string };
    expect(await kept(t.root)).toEqual([avatar]);
  });

  it("takes only so many pictures from one account in an hour, and says so", async () => {
    const t = await serve();
    const headers = { cookie: t.cookie, origin: t.origin };
    for (let seed = 0; seed < AVATAR_CHANGES_PER_HOUR; seed += 1) {
      expect((await t.ask("PUT", "/api/console/v1/avatar", headers, picture(seed))).status).toBe(200);
    }
    const last = (t.database.prepare("SELECT avatar FROM users WHERE username = 'ada'").get() as { avatar: string }).avatar;

    const refused = await t.ask("PUT", "/api/console/v1/avatar", headers, picture(1000));
    expect(refused.status).toBe(429);
    expect(JSON.parse(refused.body.toString()).error).toContain("as often as this server takes in an hour");
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    // Nothing of the one that was refused is kept, and the picture is the last one that was taken.
    expect(await kept(t.root)).toEqual([last]);

    // One account's count is its own, and taking a picture away is not putting one up.
    const bob = { cookie: `${WEB_SESSION_COOKIE}=${createWebSession(t.database, t.user("bob")).cookie}`, origin: t.origin };
    expect((await t.ask("PUT", "/api/console/v1/avatar", bob, picture(1))).status).toBe(200);
    expect((await t.ask("DELETE", "/api/console/v1/avatar", headers)).status).toBe(200);
  });

  it("counts an hour from each picture, so the first to be taken is the first to be forgotten", () => {
    const hour = 60 * 60 * 1000;
    const start = 1_000_000_000;
    for (let taken = 0; taken < AVATAR_CHANGES_PER_HOUR; taken += 1) {
      expect(allowAvatarChange("somebody", start + taken * 1000)).toEqual({ allowed: true });
    }
    const refused = allowAvatarChange("somebody", start + 30 * 60 * 1000);
    expect(refused).toEqual({ allowed: false, seconds: 30 * 60 });
    expect(allowAvatarChange("somebody else", start + 30 * 60 * 1000)).toEqual({ allowed: true });

    // A refusal is not a picture: it does not put the hour off.
    expect(allowAvatarChange("somebody", start + hour - 1)).toEqual({ allowed: false, seconds: 1 });
    expect(allowAvatarChange("somebody", start + hour)).toEqual({ allowed: true });
    expect(allowAvatarChange("somebody", start + hour + 1)).toEqual({ allowed: false, seconds: 1 });
  });
});
