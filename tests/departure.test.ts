/**
 * What somebody set up in a project, once they no longer have the place that let them: share
 * links, the project's webhooks, asset locks, and the to-dos given to them.
 */
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { activeLocks, lockAsset } from "../src/collab/locks.js";
import { createShare, findShare, shareByToken } from "../src/collab/shares.js";
import { applyTemplate, saveTemplate } from "../src/collab/templates.js";
import { createTodo, findTodo } from "../src/collab/todos.js";
import { createWebhook, findWebhook, webhooksFor } from "../src/collab/webhooks.js";
import { listDecisions } from "../src/identity/audit.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { createUser, deleteUser, disableUser, requireUser, setAdmin } from "../src/identity/users.js";
import { removeProjectMember, setProjectMember } from "../src/projects/members.js";
import { createProject, newProjectId } from "../src/projects/registry.js";
import { projectMethods } from "../src/team/methods/projects.js";
import type { MethodContext } from "../src/team/methods.js";
import { TEAM_METHODS } from "../src/team/protocol.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-departure-");
const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

/**
 * A project of ada's with a second owner, olive, who has set up one of everything: a share link
 * with no expiry, a webhook of the project, a held asset, and a to-do the project gave her. Ada
 * has a link and a webhook of her own, which nothing olive loses may touch.
 */
async function team() {
  const root = await temporaryRoot();
  const database = await openMigratedDatabase(identityLayout(root).databasePath);
  databases.push(database);
  for (const username of ["ada", "olive", "ed", "root"]) {
    await createUser(database, hasher, { username, password: "a password nobody guesses" });
  }
  const user = (name: string) => requireUser(database, name);
  const project = createProject(database, { id: newProjectId(), name: "harbour", createdBy: user("ada").id });
  const other = createProject(database, { id: newProjectId(), name: "lighthouse", createdBy: user("ada").id });
  for (const each of [project, other]) {
    setProjectMember(database, { projectId: each.id, userId: user("olive").id, role: "owner", addedBy: user("ada").id });
    removeProjectMember(database, each.id, user("root").id);
  }

  const setUp = (projectId: string) => {
    const link = createShare(database, user("olive"), { projectId, label: "for the proofreader" });
    const hook = createWebhook(database, user("olive"), { projectId, url: "https://olive.example/hook", format: "json", events: ["commit", "thread"] });
    lockAsset(database, user("olive"), { projectId, assetId: "bg-harbour", minutes: 7 * 24 * 60 });
    const todo = createTodo(database, user("ada"), { title: "redraw the harbour", projectId, visibility: "project", assigneeId: user("olive").id });
    return { link, hook, todo };
  };
  const hers = setUp(project.id);
  const elsewhere = setUp(other.id);
  const adas = {
    link: createShare(database, user("ada"), { projectId: project.id, label: "ada's own" }),
    hook: createWebhook(database, user("ada"), { projectId: project.id, url: "https://ada.example/hook", format: "json", events: ["commit"] }),
  };

  /** What of olive's is still in force in one project: [link opens, webhook delivers, holds the asset, has the to-do]. */
  const standing = (projectId: string, made: typeof hers): boolean[] => [
    shareByToken(database, made.link.token) !== undefined,
    webhooksFor(database, { type: "commit", projectId, summary: "x" }).some((hook) => hook.id === made.hook.id),
    activeLocks(database, projectId).some((lock) => lock.holderId === user("olive").id),
    findTodo(database, made.todo.id)?.assigneeId === user("olive").id,
  ];
  const adasStand = (): boolean =>
    shareByToken(database, adas.link.token) !== undefined && findWebhook(database, adas.hook.id) !== undefined;
  const audit = () => listDecisions(database, 50).map((decision) => `${decision.username} ${decision.resource}: ${decision.detail}`);
  return { database, user, project, other, hers, elsewhere, standing, adasStand, audit };
}

function contextFor(database: DatabaseSync, name: string): MethodContext {
  const user = requireUser(database, name);
  return {
    options: { database } as unknown as MethodContext["options"],
    user,
    account: { username: user.username, displayName: user.displayName } as unknown as MethodContext["account"],
    publish: () => {},
    connection: { id: "c", kernel: { agree: () => {}, forget: () => {}, agreed: () => true } },
    presence: {} as MethodContext["presence"],
  };
}

function method(name: string) {
  const found = projectMethods().find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`no method ${name}`);
  return (params: unknown, context: MethodContext) => Promise.resolve().then(() => found.handle(params, context)) as Promise<Record<string, unknown>>;
}

describe("somebody taken out of a project", () => {
  it("keeps nothing they set up in it: their links stop opening, their webhooks go, their assets and to-dos are let go", async () => {
    const t = await team();
    expect(t.standing(t.project.id, t.hers)).toEqual([true, true, true, true]);

    await method(TEAM_METHODS.projectsMembersRemove)({ project: t.project.id, username: "olive" }, contextFor(t.database, "ada"));

    expect(t.standing(t.project.id, t.hers)).toEqual([false, false, false, false]);
    // The link is taken back rather than deleted, so the owners who remain can see that it was.
    expect(findShare(t.database, t.hers.link.share.id)?.revokedAt).toBeDefined();
    // Only that project, and only hers.
    expect(t.standing(t.other.id, t.elsewhere)).toEqual([true, true, true, true]);
    expect(t.adasStand()).toBe(true);
    expect(t.audit()).toContain("olive project:harbour: no longer in the project: 1 share link taken back, 1 webhook removed, 1 asset let go, 1 to-do no longer theirs");
  });

  it("is the same by whichever road they went: a role set, a template applied", async () => {
    const t = await team();
    const template = saveTemplate(t.database, t.user("ada"), { name: "review round", body: { members: [{ username: "ed", template: "viewer" }] } });
    lockAsset(t.database, t.user("ed"), { projectId: t.project.id, assetId: "bg-quay" });
    expect(activeLocks(t.database, t.project.id).map((lock) => lock.assetId).sort()).toEqual(["bg-harbour", "bg-quay"]);
    applyTemplate(t.database, t.user("ada"), template.id, t.project.id);
    // A viewer changes no asset, so holds none.
    expect(activeLocks(t.database, t.project.id).map((lock) => lock.assetId)).toEqual(["bg-harbour"]);
  });
});

describe("an owner who is made something less", () => {
  it("loses what only an owner sets up, and keeps what the new role still covers", async () => {
    const t = await team();
    await method(TEAM_METHODS.projectsMembersSet)({ project: t.project.id, username: "olive", role: "editor" }, contextFor(t.database, "ada"));
    // An editor may still change assets and still sees the project: the asset and the to-do stay hers.
    expect(t.standing(t.project.id, t.hers)).toEqual([false, false, true, true]);
    expect(t.audit()).toContain("olive project:harbour: no longer an owner: 1 share link taken back, 1 webhook removed");

    setProjectMember(t.database, { projectId: t.project.id, userId: t.user("olive").id, role: "viewer" });
    // A viewer changes no asset, and is still somebody a to-do may be given to.
    expect(t.standing(t.project.id, t.hers)).toEqual([false, false, false, true]);
    expect(t.adasStand()).toBe(true);
  });

  it("keeps everything while she is still an owner, whatever else about her row is written again", async () => {
    const t = await team();
    setProjectMember(t.database, { projectId: t.project.id, userId: t.user("olive").id, role: "owner", addedBy: t.user("ada").id });
    expect(t.standing(t.project.id, t.hers)).toEqual([true, true, true, true]);
    expect(t.audit().filter((line) => line.startsWith("olive "))).toEqual([]);
  });
});

describe("an operator who is one no longer", () => {
  it("loses what it set up in the projects it owned only by being an operator", async () => {
    const t = await team();
    setAdmin(t.database, "root", true);
    const link = createShare(t.database, t.user("root"), { projectId: t.project.id });
    const hook = createWebhook(t.database, t.user("root"), { projectId: t.project.id, url: "https://root.example/", format: "json", events: ["commit"] });
    // An operator owns every project with or without a row, so taking the row away takes nothing.
    removeProjectMember(t.database, t.project.id, t.user("root").id);
    expect(shareByToken(t.database, link.token)).toBeDefined();

    setAdmin(t.database, "root", false);
    expect(shareByToken(t.database, link.token)).toBeUndefined();
    expect(findWebhook(t.database, hook.id)).toBeUndefined();
    expect(t.adasStand()).toBe(true);
  });

  it("loses the webhooks it made for every project, which only an operator makes", async () => {
    const t = await team();
    setAdmin(t.database, "root", true);
    setAdmin(t.database, "ed", true);
    const everywhere = createWebhook(t.database, t.user("root"), { url: "https://root.example/all", format: "json", events: ["commit", "thread"] });
    const kept = createWebhook(t.database, t.user("ed"), { url: "https://ops.example/all", format: "json", events: ["commit"] });
    const told = () => webhooksFor(t.database, { type: "commit", projectId: t.project.id, summary: "x" }).map((hook) => hook.id);
    expect(told()).toContain(everywhere.id);

    setAdmin(t.database, "root", false);
    expect(told()).not.toContain(everywhere.id);
    expect(told()).toContain(kept.id);
    expect(t.audit()).toContain("root server:webhooks: no longer an operator: 1 webhook removed");

    disableUser(t.database, "ed");
    expect(told()).not.toContain(kept.id);
    expect(t.audit()).toContain("ed server:webhooks: account disabled: 1 webhook removed");
  });
});

describe("an account that is stopped", () => {
  it("is disabled out of every link, webhook and asset it holds, and keeps the to-dos its place still has", async () => {
    const t = await team();
    disableUser(t.database, "olive");
    // She is still a member, so enabling her again finds her to-dos where they were.
    expect(t.standing(t.project.id, t.hers)).toEqual([false, false, false, true]);
    expect(t.standing(t.other.id, t.elsewhere)).toEqual([false, false, false, true]);
    expect(t.adasStand()).toBe(true);
    expect(t.audit()).toContain("olive project:lighthouse: account disabled: 1 share link taken back, 1 webhook removed, 1 asset let go");
  });

  it("is deleted out of all of it", async () => {
    const t = await team();
    deleteUser(t.database, "olive");
    expect(t.standing(t.project.id, t.hers)).toEqual([false, false, false, false]);
    expect(t.standing(t.other.id, t.elsewhere)).toEqual([false, false, false, false]);
    expect(t.adasStand()).toBe(true);
  });
});
