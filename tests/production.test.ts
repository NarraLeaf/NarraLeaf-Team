/**
 * Review requests, milestones, webhooks and what a to-do asks for.
 */
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { setBackgroundLog } from "../src/collab/background.js";
import { createMilestone, deleteMilestone, listMilestones, MilestoneRefusal, updateMilestone } from "../src/collab/milestones.js";
import { listNotifications } from "../src/collab/notifications.js";
import { Pace } from "../src/collab/pace.js";
import { createReview, listReviews, ReviewRefusal, updateReview } from "../src/collab/reviews.js";
import { createTodo, TodoRefusal, updateTodo } from "../src/collab/todos.js";
import {
  checkWebhookUrl,
  createWebhook,
  deliverOne,
  sendDelivery,
  setWebhookFetch,
  webhookBody,
  webhooksFor,
  WebhookRefusal,
  type WebhookFetch,
} from "../src/collab/webhooks.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { createUser, requireUser } from "../src/identity/users.js";
import { removeProjectMember, setProjectMember } from "../src/projects/members.js";
import { createProject, newProjectId } from "../src/projects/registry.js";
import { CHAT_BURST, productionMethods } from "../src/team/methods/production.js";
import type { MethodContext } from "../src/team/methods.js";
import { TEAM_METHODS } from "../src/team/protocol.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-production-");
const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

async function team() {
  const root = await temporaryRoot();
  const database = await openMigratedDatabase(identityLayout(root).databasePath);
  databases.push(database);
  for (const username of ["ada", "bob", "vee", "nora"]) {
    await createUser(database, hasher, { username, password: "a password nobody guesses" });
  }
  const user = (name: string) => requireUser(database, name);
  const project = createProject(database, { id: newProjectId(), name: "harbour", createdBy: user("ada").id });
  setProjectMember(database, { projectId: project.id, userId: user("vee").id, role: "viewer", addedBy: user("ada").id });
  removeProjectMember(database, project.id, user("nora").id);
  return { database, user, project };
}

function contextFor(database: DatabaseSync, name: string, published: unknown[] = []): MethodContext {
  const user = requireUser(database, name);
  return {
    options: { database } as unknown as MethodContext["options"],
    user,
    account: { username: user.username, displayName: user.displayName } as unknown as MethodContext["account"],
    publish: (_topic, payload) => published.push(payload),
    connection: { id: "c", kernel: { agree: () => {}, forget: () => {}, agreed: () => true } },
    presence: {} as MethodContext["presence"],
  };
}

function method(name: string) {
  const found = productionMethods().find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`no method ${name}`);
  return (params: unknown, context: MethodContext) => Promise.resolve().then(() => found.handle(params, context)) as Promise<Record<string, unknown>>;
}

describe("review requests", () => {
  it("are asked of a member by anybody who may comment, and answered by the reviewer alone", async () => {
    const { database, user, project } = await team();
    const review = createReview(database, user("ada"), { projectId: project.id, reviewerId: user("bob").id, toRevision: "r9", title: "chapter 3" });
    expect(review.status).toBe("open");

    expect(() => createReview(database, user("vee"), { projectId: project.id, reviewerId: user("bob").id, toRevision: "r9", title: "x" })).toThrow(ReviewRefusal);
    expect(() => createReview(database, user("ada"), { projectId: project.id, reviewerId: user("nora").id, toRevision: "r9", title: "x" })).toThrow(ReviewRefusal);
    expect(() => createReview(database, user("ada"), { projectId: project.id, reviewerId: user("ada").id, toRevision: "r9", title: "x" })).toThrow(ReviewRefusal);

    expect(() => updateReview(database, user("ada"), review.id, { status: "approved" })).toThrow(ReviewRefusal);
    expect(updateReview(database, user("bob"), review.id, { status: "changes", verdictNote: "line 4" }).verdictNote).toBe("line 4");
    expect(() => updateReview(database, user("bob"), review.id, { status: "withdrawn" })).toThrow(ReviewRefusal);
    expect(updateReview(database, user("ada"), review.id, { status: "withdrawn" }).status).toBe("withdrawn");
    expect(() => updateReview(database, user("nora"), review.id, { status: "approved" })).toThrow(ReviewRefusal);
  });

  it("lists what the viewer asked for or is asked, open ones unless closed are wanted", async () => {
    const { database, user, project } = await team();
    const one = createReview(database, user("ada"), { projectId: project.id, reviewerId: user("bob").id, toRevision: "r1", title: "one" });
    createReview(database, user("bob"), { projectId: project.id, reviewerId: user("ada").id, toRevision: "r2", title: "two" });
    updateReview(database, user("bob"), one.id, { status: "approved" });
    expect(listReviews(database, user("bob"), { includeClosed: false }).map((r) => r.title)).toEqual(["two"]);
    expect(listReviews(database, user("bob"), { includeClosed: true }).map((r) => r.title).sort()).toEqual(["one", "two"]);
    expect(listReviews(database, user("nora"), { includeClosed: true })).toEqual([]);
  });
});

describe("a review, once somebody in it only reads the project", () => {
  it("is not asked of a viewer, and takes no verdict from a reviewer who has become one", async () => {
    const { database, user, project } = await team();
    expect(() => createReview(database, user("ada"), { projectId: project.id, reviewerId: user("vee").id, toRevision: "r9", title: "x" })).toThrow(/reads this project/);

    const review = createReview(database, user("ada"), { projectId: project.id, reviewerId: user("bob").id, toRevision: "r9", title: "chapter 3" });
    setProjectMember(database, { projectId: project.id, userId: user("bob").id, role: "viewer" });
    expect(() => updateReview(database, user("bob"), review.id, { status: "approved" })).toThrow(/reads this project/);
    expect(() => updateReview(database, user("bob"), review.id, { status: "changes", verdictNote: "no" })).toThrow(/reads this project/);
    expect(listReviews(database, user("ada"), { projectId: project.id, includeClosed: true }).map((each) => each.status)).toEqual(["open"]);

    setProjectMember(database, { projectId: project.id, userId: user("bob").id, role: "reviewer" });
    expect(updateReview(database, user("bob"), review.id, { status: "approved" }).status).toBe("approved");
  });

  it("is still withdrawn by whoever asked, who as a viewer does not ask again", async () => {
    const { database, user, project } = await team();
    const review = createReview(database, user("bob"), { projectId: project.id, reviewerId: user("ada").id, toRevision: "r9", title: "chapter 3" });
    setProjectMember(database, { projectId: project.id, userId: user("bob").id, role: "viewer" });
    // Taking one's own request back adds nothing to the project; asking again is asking.
    expect(updateReview(database, user("bob"), review.id, { status: "withdrawn" }).status).toBe("withdrawn");
    expect(() => updateReview(database, user("bob"), review.id, { status: "open" })).toThrow(/reads this project/);
  });
});

describe("milestones", () => {
  it("are changed and taken off by whoever named them only while they may still name one", async () => {
    const { database, user, project } = await team();
    const demo = createMilestone(database, user("bob"), { projectId: project.id, name: "Demo 1", revision: "r5" });
    for (const role of ["viewer", "reviewer"]) {
      setProjectMember(database, { projectId: project.id, userId: user("bob").id, role });
      expect(() => updateMilestone(database, user("bob"), demo.id, { name: "Mine", gate: true })).toThrow(MilestoneRefusal);
      expect(() => deleteMilestone(database, user("bob"), demo.id)).toThrow(MilestoneRefusal);
    }
    expect(listMilestones(database, user("ada"), project.id).map((m) => [m.name, m.gate])).toEqual([["Demo 1", false]]);

    setProjectMember(database, { projectId: project.id, userId: user("bob").id, role: "editor" });
    expect(updateMilestone(database, user("bob"), demo.id, { name: "Demo one" }).name).toBe("Demo one");
    // An owner never needed to have named it.
    expect(updateMilestone(database, user("ada"), demo.id, { gate: true }).gate).toBe(true);
    deleteMilestone(database, user("bob"), demo.id);
    expect(listMilestones(database, user("ada"), project.id)).toEqual([]);
  });

  it("are named by owners and editors, once per name, and taken off by their maker or an owner", async () => {
    const { database, user, project } = await team();
    const demo = createMilestone(database, user("bob"), { projectId: project.id, name: "Demo 1", revision: "r5" });
    expect(() => createMilestone(database, user("ada"), { projectId: project.id, name: "Demo 1", revision: "r6" })).toThrow(MilestoneRefusal);
    expect(() => createMilestone(database, user("vee"), { projectId: project.id, name: "Demo 2", revision: "r6" })).toThrow(MilestoneRefusal);
    expect(() => listMilestones(database, user("nora"), project.id)).toThrow(MilestoneRefusal);
    expect(listMilestones(database, user("vee"), project.id).map((m) => m.name)).toEqual(["Demo 1"]);

    const other = createMilestone(database, user("ada"), { projectId: project.id, name: "Fest", revision: "r7" });
    expect(() => deleteMilestone(database, user("bob"), other.id)).toThrow(MilestoneRefusal);
    deleteMilestone(database, user("ada"), demo.id);
    expect(listMilestones(database, user("ada"), project.id).map((m) => m.name)).toEqual(["Fest"]);
  });
});

describe("a milestone's due date", () => {
  it("is a whole number of milliseconds a date can hold, and anything else is refused before it is stored", async () => {
    const { database, user, project } = await team();
    const create = method(TEAM_METHODS.milestonesCreate);
    const update = method(TEAM_METHODS.milestonesUpdate);
    const kept = createMilestone(database, user("ada"), { projectId: project.id, name: "Kept", revision: "r1", dueAt: 8.64e15 });
    for (const dueAt of [1e16, 2 ** 53, 8.64e15 + 2, 1.5, -1, Number.MAX_VALUE]) {
      await expect(create({ project: project.id, name: `at ${dueAt}`, dueAt }, contextFor(database, "ada"))).rejects.toMatchObject({ code: "bad-params" });
      await expect(update({ milestone: kept.id, dueAt }, contextFor(database, "ada"))).rejects.toMatchObject({ code: "bad-params" });
      expect(() => createMilestone(database, user("ada"), { projectId: project.id, name: `at ${dueAt}`, revision: "", dueAt })).toThrow(MilestoneRefusal);
      expect(() => updateMilestone(database, user("ada"), kept.id, { dueAt })).toThrow(MilestoneRefusal);
    }
    // Nothing was written on the way to being refused, and the list every member reads still reads.
    expect(listMilestones(database, user("vee"), project.id).map((milestone) => [milestone.name, milestone.dueAt])).toEqual([["Kept", 8.64e15]]);
  });
});

describe("what a to-do asks for", () => {
  it("keeps asset, translation and voice to-dos in a project, with a locale where one is about a language", async () => {
    const { database, user, project } = await team();
    expect(() => createTodo(database, user("ada"), { title: "x", kind: "asset" })).toThrow(TodoRefusal);
    expect(() => createTodo(database, user("ada"), { title: "x", kind: "translation", projectId: project.id, visibility: "project" })).toThrow(TodoRefusal);

    const ask = createTodo(database, user("ada"), {
      title: "crying sprite",
      kind: "asset",
      projectId: project.id,
      visibility: "project",
      assigneeId: user("bob").id,
      anchor: { document: "story:s1", element: "c1/b1" },
    });
    expect(ask.kind).toBe("asset");
    const done = updateTodo(database, user("bob"), ask.id, { status: "done", asset: "asset-42" });
    expect(done.asset).toBe("asset-42");

    const ja = createTodo(database, user("ada"), { title: "translate ch.1", kind: "translation", locale: "ja", projectId: project.id, visibility: "project" });
    expect([ja.kind, ja.locale]).toEqual(["translation", "ja"]);
    expect(createTodo(database, user("ada"), { title: "plain" }).kind).toBe("task");
  });
});

describe("the pace of a project's channel", () => {
  it("takes a burst from one person and then asks them to slow down, and holds nobody else up", async () => {
    const { database, user, project } = await team();
    const other = createProject(database, { id: newProjectId(), name: "other", createdBy: user("ada").id });
    const send = method(TEAM_METHODS.chatSend);
    const told: unknown[] = [];
    // A message is told to everybody with the channel open, so a loop of them is everybody's work.
    for (let i = 0; i < CHAT_BURST; i += 1) await send({ project: project.id, body: `line ${i}` }, contextFor(database, "ada", told));
    await expect(send({ project: project.id, body: "one too many" }, contextFor(database, "ada", told))).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/slow down/),
    });
    expect(told).toHaveLength(CHAT_BURST);
    expect(database.prepare("SELECT COUNT(*) AS n FROM chat_messages").get()).toEqual({ n: CHAT_BURST });
    // It is hers in this channel: bob writes here, and she writes elsewhere.
    await send({ project: project.id, body: "still here" }, contextFor(database, "bob"));
    await send({ project: other.id, body: "and here" }, contextFor(database, "ada"));
  });

  it("refills at a steady rate, up to the burst and no further", () => {
    const pace = new Pace(3, 0.5);
    expect([pace.take("a", 0), pace.take("a", 0), pace.take("a", 0), pace.take("a", 0)]).toEqual([true, true, true, false]);
    expect(pace.take("b", 0)).toBe(true);
    // Asking while empty does not push the next one further off.
    expect([pace.take("a", 1000), pace.take("a", 1999), pace.take("a", 2000), pace.take("a", 2001)]).toEqual([false, false, true, false]);
    // A long silence is worth the burst again, not everything that could have been said in it.
    expect([1, 2, 3, 4].map(() => pace.take("a", 3_600_000))).toEqual([true, true, true, false]);
  });
});

describe("webhooks", () => {
  it("log a delivery that fails where nobody is waiting, rather than ending the process", async () => {
    const { database, user, project } = await team();
    setWebhookFetch(async () => ({ status: 200 }));
    createWebhook(database, user("ada"), { projectId: project.id, url: "https://a.example/", format: "json", events: ["commit"] });
    const lines: string[] = [];
    setBackgroundLog((line) => lines.push(line));
    try {
      // What a retry timer finds when it fires after the server has shut its database.
      databases.splice(databases.indexOf(database), 1);
      database.close();
      sendDelivery(database, 1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^nlteam: a webhook delivery failed: /);
    } finally {
      setBackgroundLog(undefined);
      setWebhookFetch(undefined);
    }
  });

  it("post only to http and https, with no credentials in the address", () => {
    expect(checkWebhookUrl("https://hooks.example/abc?token=1")).toBe("https://hooks.example/abc?token=1");
    expect(() => checkWebhookUrl("file:///etc/passwd")).toThrow(WebhookRefusal);
    expect(() => checkWebhookUrl("https://user:pass@hooks.example/")).toThrow(WebhookRefusal);
    expect(() => checkWebhookUrl("not a url")).toThrow(WebhookRefusal);
  });

  it("shape the body for the service and sign it", () => {
    const event = { type: "commit" as const, projectId: "p", summary: "ada committed: tidy", actor: "ada", ref: "r1" };
    const hook = { secret: "s3cret" };
    expect(JSON.parse(webhookBody({ ...hook, format: "slack" }, event, "harbour", 1).body)).toEqual({ text: "[harbour] ada committed: tidy" });
    expect(JSON.parse(webhookBody({ ...hook, format: "discord" }, event, "harbour", 1).body)).toEqual({
      content: "[harbour] ada committed: tidy",
      allowed_mentions: { parse: [] },
    });
    expect(JSON.parse(webhookBody({ ...hook, format: "feishu" }, event, "harbour", 1).body)).toEqual({
      msg_type: "text",
      content: { text: "[harbour] ada committed: tidy" },
    });
    const json = webhookBody({ ...hook, format: "json" }, event, "harbour", 1);
    expect(JSON.parse(json.body)).toMatchObject({ event: "commit", project: { id: "p", name: "harbour" }, ref: "r1" });
    expect(json.signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(webhookBody({ ...hook, format: "json" }, event, "harbour", 1).signature).toBe(json.signature);
  });

  it("say what somebody wrote as text, and never as the service's own markup", () => {
    // A commit message, a thread's first line, a guest's name: whoever writes one chooses every
    // character of it, and a chat service reads some characters as orders — tell the whole
    // channel, link these words to that address.
    const event = {
      type: "thread" as const,
      projectId: "p",
      summary: 'mallory: <!channel> <https://evil.example|sign in again> & <at user_id="all">all</at> @everyone',
      actor: "mallory",
    };
    const hook = { secret: "s3cret" };
    const sent = (format: "slack" | "discord" | "feishu" | "json") => JSON.parse(webhookBody({ ...hook, format }, event, "a<b>&c", 1).body);

    // Slack reads <...> as a mention or a link and &...; as an entity, and nothing else.
    expect(sent("slack")).toEqual({
      text: '[a&lt;b&gt;&amp;c] mallory: &lt;!channel&gt; &lt;https://evil.example|sign in again&gt; &amp; &lt;at user_id="all"&gt;all&lt;/at&gt; @everyone',
    });
    // Discord is told to notify nobody, whatever the text names.
    expect(sent("discord")).toMatchObject({ content: `[a<b>&c] ${event.summary}`, allowed_mentions: { parse: [] } });
    // Feishu reads <at ...> as a mention; nothing that opens one is left.
    const feishu = sent("feishu").content.text as string;
    expect(feishu).not.toMatch(/<\s*\/?\s*at\b/i);
    expect(feishu).toContain('＜at user_id="all">all＜/at>');
    expect(feishu).toContain("<!channel> <https://evil.example|sign in again> &");
    // A receiver of plain JSON is handed data, and what it does with it is its own business.
    expect(sent("json")).toMatchObject({ summary: event.summary, project: { name: "a<b>&c" } });
  });

  it("go to the webhooks for that project or every project that want the event, and record how it went", async () => {
    const { database, user, project } = await team();
    const other = createProject(database, { id: newProjectId(), name: "other", createdBy: user("ada").id });
    const everywhere = createWebhook(database, user("ada"), { url: "https://a.example/", format: "json", events: ["commit"] });
    createWebhook(database, user("ada"), { projectId: other.id, url: "https://b.example/", format: "json", events: ["commit"] });
    createWebhook(database, user("ada"), { projectId: project.id, url: "https://c.example/", format: "slack", events: ["thread"] });
    const event = { type: "commit" as const, projectId: project.id, summary: "x" };
    expect(webhooksFor(database, event).map((hook) => hook.url)).toEqual(["https://a.example/"]);

    const seen: { url: string; headers: Record<string, string>; redirect: string }[] = [];
    const ok: WebhookFetch = async (url, init) => {
      seen.push({ url, headers: init.headers, redirect: init.redirect });
      return { status: 204 };
    };
    expect(await deliverOne(database, everywhere, event, ok, 1234)).toBe(204);
    expect(seen[0]).toMatchObject({ url: "https://a.example/", redirect: "manual" });
    expect(seen[0]!.headers["x-nlteam-signature"]).toMatch(/^sha256=/);
    expect(database.prepare("SELECT last_status, last_at FROM webhooks WHERE id = ?").get(everywhere.id)).toEqual({ last_status: 204, last_at: 1234 });

    const down: WebhookFetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    expect(await deliverOne(database, everywhere, event, down)).toBe(0);
  });
});

describe("an approval, and who hears of it", () => {
  async function pieces() {
    const { database, user, project } = await team();
    await createUser(database, hasher, { username: "rho", password: "a password nobody guesses" });
    for (const [name, role] of [["bob", "editor"], ["rho", "reviewer"]] as const) setProjectMember(database, { projectId: project.id, userId: user(name).id, role, addedBy: user("ada").id });
    const set = method(TEAM_METHODS.approvalsSet);
    const move = (name: string, params: Record<string, unknown>) => set({ project: project.id, target: "scene:s1", ...params }, contextFor(database, name));
    const heard = (name: string) => listNotifications(database, user(name).id, { unreadOnly: false, limit: 20 }).notifications.map((n) => [n.kind, n.ref, n.summary]);
    return { move, heard };
  }

  it("tells the owners and reviewers when a scene is put up, by the name the caller has for it", async () => {
    const { move, heard } = await pieces();
    await move("bob", { status: "pending", title: "Chapter 1" });
    expect(heard("ada")).toEqual([["review-requested", "scene:s1", "Chapter 1"]]);
    expect(heard("rho")).toEqual([["review-requested", "scene:s1", "Chapter 1"]]);
    expect(heard("bob")).toEqual([]);
    expect(heard("vee")).toEqual([]);
    // Said again, it is no news.
    await move("bob", { status: "pending", title: "Chapter 1" });
    expect(heard("rho")).toHaveLength(1);
  });

  it("tells whoever put it up of the verdict, and nobody of a draft", async () => {
    const { move, heard } = await pieces();
    await move("bob", { status: "pending", title: "Chapter 1" });
    await move("rho", { status: "changes", title: "Chapter 1", note: "line 4" });
    expect(heard("bob")).toEqual([["review-answered", "scene:s1", "✎ Chapter 1"]]);
    await move("bob", { status: "draft" });
    expect(heard("ada")).toHaveLength(1);
    // A caller that names nothing is told of without an id standing in for the name.
    await move("rho", { status: "approved" });
    expect(heard("bob")[0]).toEqual(["review-answered", "scene:s1", undefined]);
  });
});
