/**
 * The lists that have no next page, and how much one answer of each carries.
 *
 * Every one of them used to answer with every row it held, each row as long as its fields allow,
 * which for a project somebody had filled on purpose was an answer of tens of megabytes: built
 * whole in the server's memory and larger than any reader on the other end takes. Each now
 * carries what fits in a page, newest or most pressing first, and the tables with no ceiling of
 * their own have one.
 */
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { PROJECT_APPROVAL_HISTORY_LIMIT, PROJECT_APPROVALS_LIMIT, setApproval } from "../src/collab/approvals.js";
import { FILTERS_PER_ACCOUNT, saveFilter } from "../src/collab/filters.js";
import { GLOSSARY_ENTRY_BYTES, setGlossaryEntry } from "../src/collab/glossary.js";
import { bodyFromProject, saveTemplate, TEMPLATE_BODY_BYTES } from "../src/collab/templates.js";
import { PROJECT_VOICE_LIMIT, setVoice } from "../src/collab/voice.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { createUser, requireUser, setAdmin } from "../src/identity/users.js";
import { setProjectMember } from "../src/projects/members.js";
import { createProject, newProjectId } from "../src/projects/registry.js";
import { collabMethods } from "../src/team/methods/collab.js";
import { planningMethods } from "../src/team/methods/planning.js";
import { productionMethods } from "../src/team/methods/production.js";
import type { MethodContext } from "../src/team/methods.js";
import { ANSWER_BYTES_LIMIT, PAGE_BYTES_LIMIT, TEAM_METHODS } from "../src/team/protocol.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-lists-");
const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

/** As long as a note in planning may be, and three bytes a character. */
const NOTE = "界".repeat(2000);
/** As long as a note in production may be. */
const LONG = "界".repeat(8000);
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf-8");

async function team() {
  const root = await temporaryRoot();
  const database = await openMigratedDatabase(identityLayout(root).databasePath);
  databases.push(database);
  for (const username of ["ada", "bob"]) {
    await createUser(database, hasher, { username, password: "a password nobody guesses" });
  }
  // An operator may make projects, which is who keeps templates.
  setAdmin(database, "ada", true);
  const user = (name: string) => requireUser(database, name);
  const project = createProject(database, { id: newProjectId(), name: "harbour", createdBy: user("ada").id });
  setProjectMember(database, { projectId: project.id, userId: user("bob").id, role: "reviewer" });

  /** Rows written underneath, `count` of them, numbered `i` from 1: what a filled table looks like without filling it a call at a time. */
  const fill = (count: number, insert: string, ...values: (string | number | null)[]): void => {
    database.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ${insert}`).run(count, ...values);
  };
  const methods = [...collabMethods(), ...planningMethods(), ...productionMethods()];
  const call = async (name: string, params: unknown, as = "ada"): Promise<Record<string, unknown[]>> => {
    const found = methods.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`no method ${name}`);
    const caller = user(as);
    const context = {
      options: { database } as unknown as MethodContext["options"],
      user: caller,
      account: { username: caller.username, displayName: caller.displayName } as unknown as MethodContext["account"],
      publish: () => {},
      connection: { id: "c", kernel: { agree: () => {}, forget: () => {}, agreed: () => true } },
      presence: {} as MethodContext["presence"],
    } satisfies MethodContext;
    return (await found.handle(params, context)) as Record<string, unknown[]>;
  };
  return { database, user, project, fill, call };
}

/** An answer no reader refuses, which still says something. */
function expectCarried(answer: unknown, rows: unknown[], held: number): void {
  expect(bytes(answer)).toBeLessThan(ANSWER_BYTES_LIMIT);
  expect(rows.length).toBeGreaterThan(10);
  expect(rows.length).toBeLessThan(held);
}

describe("where a project's voiced lines stand", () => {
  const INSERT = "INSERT INTO voice_lines (project_id, locale, line, status, take, note, updated_by, updated_at) ";

  it("answers with what fits, the lines needing a retake first and then the newest", async () => {
    const { database, project, fill, call } = await team();
    fill(3000, `${INSERT} SELECT ?, 'ja', 'line-' || i, 'recorded', NULL, ?, NULL, i FROM n`, project.id, NOTE);
    database.prepare(`${INSERT} VALUES (?, 'ja', 'the-old-retake', 'retake', 2, 'too quiet', NULL, 0)`).run(project.id);
    const answer = await call(TEAM_METHODS.voiceList, { project: project.id });
    const lines = answer["lines"] as { line: string }[];
    expectCarried(answer, lines, 3001);
    expect(lines.slice(0, 3).map((line) => line.line)).toEqual(["the-old-retake", "line-3000", "line-2999"]);
  });

  it("keeps so many lines for a project and says so, and goes on changing the ones it has", async () => {
    const { database, user, project, fill } = await team();
    fill(PROJECT_VOICE_LIMIT, `${INSERT} SELECT ?, 'ja', 'line-' || i, 'recorded', NULL, NULL, NULL, i FROM n`, project.id);
    const set = (lines: string[], status: "recorded" | "retake" | "none") => setVoice(database, user("ada"), { projectId: project.id, locale: "ja", lines, status });
    expect(() => set(["one-more"], "recorded")).toThrow(new RegExp(`${PROJECT_VOICE_LIMIT} lines.*not recorded`));
    expect(() => set(["line-5", "one-more"], "retake")).toThrow(/lines/);
    // Nothing of a refused call is kept, the line it would have changed included.
    expect(database.prepare("SELECT status FROM voice_lines WHERE line = 'line-5'").get()).toEqual({ status: "recorded" });
    expect(set(["line-5"], "retake").map((line) => line.status)).toEqual(["retake"]);
    set(["line-6"], "none");
    expect(set(["one-more"], "recorded")).toHaveLength(1);
  });

  it("refuses one call that would put a long note on more lines than an answer carries, and keeps none of it", async () => {
    const { database, user, project } = await team();
    const lines = Array.from({ length: 2000 }, (_, i) => `line-${i}`);
    const set = (named: string[]) => setVoice(database, user("ada"), { projectId: project.id, locale: "ja", lines: named, status: "retake", note: NOTE });
    expect(() => set(lines)).toThrow(/fewer lines at once/);
    expect(database.prepare("SELECT COUNT(*) AS n FROM voice_lines").get()).toEqual({ n: 0 });
    const some = set(lines.slice(0, 100));
    expect(some).toHaveLength(100);
    expect(bytes(some)).toBeLessThan(PAGE_BYTES_LIMIT);
  });
});

describe("a project's glossary", () => {
  it("answers with what fits, the terms changed last, in the order a glossary is read", async () => {
    const { project, fill, call } = await team();
    fill(
      400,
      `INSERT INTO glossary (id, project_id, term, translations, note, created_by, updated_by, created_at, updated_at)
       SELECT 'g' || i, ?, 'term ' || printf('%04d', 1000 - i), ?, NULL, NULL, NULL, i, i FROM n`,
      project.id,
      JSON.stringify({ ja: NOTE.slice(0, 1000), zh: NOTE.slice(0, 1000), ko: NOTE.slice(0, 1000) }),
    );
    const answer = await call(TEAM_METHODS.glossaryList, { project: project.id });
    const entries = answer["entries"] as { id: string; term: string }[];
    expectCarried(answer, entries, 400);
    // The newest is the term that sorts first here, and what is kept is the newest run of them.
    expect(entries[0]?.id).toBe("g400");
    expect(entries.map((entry) => entry.term)).toEqual(entries.map((entry) => entry.term).sort());
    expect(entries.map((entry) => entry.id)).not.toContain("g1");
  });

  it("refuses a term whose translations together are longer than a term keeps", async () => {
    const { database, user, project } = await team();
    const translations = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`x${String.fromCharCode(97 + (i % 26))}-L${i}`, NOTE.slice(0, 1000)]));
    expect(() => setGlossaryEntry(database, user("ada"), { projectId: project.id, term: "Excalibur", translations })).toThrow(
      new RegExp(`${GLOSSARY_ENTRY_BYTES / 1024} KiB`),
    );
    expect(setGlossaryEntry(database, user("ada"), { projectId: project.id, term: "Excalibur", translations: { ja: "エクスカリバー" } }).term).toBe("Excalibur");
  });
});

describe("where a project's scenes and assets stand", () => {
  const INSERT = "INSERT INTO approvals (project_id, target, status, by_id, note, at) ";
  const HISTORY = "INSERT INTO approval_history (project_id, target, status, by_id, note, at) ";

  it("answers with what fits, the latest moves first", async () => {
    const { project, fill, call } = await team();
    fill(1000, `${INSERT} SELECT ?, 'scene:' || i, 'changes', NULL, ?, i FROM n`, project.id, LONG);
    const answer = await call(TEAM_METHODS.approvalsList, { project: project.id });
    const approvals = answer["approvals"] as { target: string }[];
    expectCarried(answer, approvals, 1000);
    expect(approvals.slice(0, 2).map((approval) => approval.target)).toEqual(["scene:1000", "scene:999"]);
  });

  it("answers with the latest of one target's history that fits, oldest of those first", async () => {
    const { project, fill, call } = await team();
    fill(600, `${HISTORY} SELECT ?, 'scene:1', 'changes', NULL, ?, i FROM n`, project.id, LONG);
    const answer = await call(TEAM_METHODS.approvalsHistory, { project: project.id, target: "scene:1" });
    const changes = answer["changes"] as { at: number }[];
    expectCarried(answer, changes, 600);
    expect(changes.at(-1)?.at).toBe(600);
    expect(changes.map((change) => change.at)).toEqual(changes.map((change) => change.at).sort((a, b) => a - b));
  });

  it("keeps so many targets for a project and says so, and goes on moving the ones it has", async () => {
    const { database, user, project, fill } = await team();
    fill(PROJECT_APPROVALS_LIMIT, `${INSERT} SELECT ?, 'scene:' || i, 'draft', NULL, NULL, i FROM n`, project.id);
    const move = (target: string) => setApproval(database, user("ada"), { projectId: project.id, target, status: "pending" });
    expect(() => move("scene:new")).toThrow(new RegExp(`${PROJECT_APPROVALS_LIMIT} scenes and assets`));
    expect(move("scene:7").status).toBe("pending");
  });

  it("keeps so many moves for a project and says so", async () => {
    const { database, user, project, fill } = await team();
    fill(PROJECT_APPROVAL_HISTORY_LIMIT - 1, `${HISTORY} SELECT ?, 'scene:1', 'draft', NULL, NULL, i FROM n`, project.id);
    const move = (status: "pending" | "draft") => setApproval(database, user("ada"), { projectId: project.id, target: "scene:1", status });
    expect(move("pending").status).toBe("pending");
    expect(() => move("draft")).toThrow(new RegExp(`${PROJECT_APPROVAL_HISTORY_LIMIT} moves`));
    // The standing is as the last move that was kept left it.
    expect(database.prepare("SELECT status FROM approvals WHERE target = 'scene:1'").get()).toEqual({ status: "pending" });
  });
});

describe("the rest of what a project lists whole", () => {
  it("answers with as many to-dos as fit, in the order a board reads them", async () => {
    const { user, project, fill, call } = await team();
    fill(
      1000,
      `INSERT INTO todos (id, owner_id, assignee_id, project_id, title, body, status, visibility, created_at, updated_at)
       SELECT 't' || i, ?, NULL, ?, 'todo ' || i, ?, 'open', 'project', i, i FROM n`,
      user("ada").id,
      project.id,
      LONG,
    );
    for (const params of [{ project: project.id }, {}]) {
      const answer = await call(TEAM_METHODS.todosList, params);
      const todos = answer["todos"] as { id: string }[];
      expectCarried(answer, todos, 1000);
      expect(todos[0]?.id).toBe("t1000");
    }
  });

  it("answers with as many reviews, milestones, builds and share links as fit, newest first", async () => {
    const { user, project, fill, call } = await team();
    fill(
      200,
      `INSERT INTO reviews (id, project_id, requester_id, reviewer_id, from_revision, to_revision, title, note, status, verdict_note, created_at, updated_at)
       SELECT 'r' || i, ?, ?, ?, NULL, 'r9', 'review ' || i, ?, 'open', ?, i, i FROM n`,
      project.id,
      user("ada").id,
      user("bob").id,
      LONG,
      LONG,
    );
    fill(500, "INSERT INTO milestones (id, project_id, name, revision, note, created_by, created_at) SELECT 'm' || i, ?, 'milestone ' || i, 'r1', ?, NULL, i FROM n", project.id, LONG);
    fill(
      1500,
      `INSERT INTO builds (id, project_id, name, note, revision, platform, file, size, sha256, uploaded_by, created_at, latest)
       SELECT 'b' || i, ?, 'build ' || i, ?, NULL, NULL, 'g.zip', 1, 's', NULL, i, 0 FROM n`,
      project.id,
      NOTE,
    );
    fill(
      1500,
      `INSERT INTO share_links (id, project_id, token_hash, label, scope, revision, paths, allow_comments, expires_at, revoked_at, created_by, created_at, last_used_at, uses)
       SELECT 's' || i, ?, 'hash-' || i, 'link ' || i, 'story', 'head', ?, 0, NULL, NULL, NULL, i, NULL, 0 FROM n`,
      project.id,
      JSON.stringify(Array.from({ length: 20 }, (_, i) => `story/${"章".repeat(100)}-${i}.story`)),
    );
    const lists: [string, string, number, string][] = [
      [TEAM_METHODS.reviewsList, "reviews", 200, "r200"],
      [TEAM_METHODS.milestonesList, "milestones", 500, "m500"],
      [TEAM_METHODS.buildsList, "builds", 1500, "b1500"],
      [TEAM_METHODS.sharesList, "shares", 1500, "s1500"],
    ];
    for (const [name, key, held, newest] of lists) {
      const answer = await call(name, { project: project.id });
      const rows = answer[key] as { id: string }[];
      expectCarried(answer, rows, held);
      expect(rows[0]?.id, name).toBe(newest);
    }
  });

  it("answers with as many saved filters as fit, and keeps so many for one account", async () => {
    const { database, user, fill, call } = await team();
    const INSERT = "INSERT INTO saved_filters (id, user_id, scope, name, query, created_at) ";
    fill(FILTERS_PER_ACCOUNT, `${INSERT} SELECT 'f' || i, ?, 'list-' || printf('%04d', i), 'mine', ?, i FROM n`, user("ada").id, JSON.stringify({ text: LONG }));
    const answer = await call(TEAM_METHODS.filtersList, {});
    const filters = answer["filters"] as { id: string; scope: string }[];
    expectCarried(answer, filters, FILTERS_PER_ACCOUNT);
    expect(filters.at(-1)?.id).toBe(`f${FILTERS_PER_ACCOUNT}`);
    expect(filters.map((filter) => filter.scope)).toEqual(filters.map((filter) => filter.scope).sort());

    const save = (scope: string) => saveFilter(database, user("ada"), { scope, name: "mine", query: "{}" });
    expect(() => save("one-more-list")).toThrow(new RegExp(`${FILTERS_PER_ACCOUNT} saved filters`));
    // Saving over one it has is not one more.
    expect(save("list-0007").query).toBe("{}");
  });
});

describe("a project template", () => {
  const heavy = (count: number) => ({ todos: Array.from({ length: count }, (_, i) => ({ title: `to-do ${i}`, body: LONG })) });

  it("holds so much and no more, whether it is written out or made from a project", async () => {
    const { database, user, project, fill } = await team();
    expect(() => saveTemplate(database, user("ada"), { name: "everything", body: heavy(500) })).toThrow(new RegExp(`${TEMPLATE_BODY_BYTES / 1024} KiB`));

    fill(
      600,
      `INSERT INTO todos (id, owner_id, assignee_id, project_id, title, body, status, visibility, created_at, updated_at)
       SELECT 't' || i, ?, NULL, ?, 'todo ' || i, ?, 'open', 'project', i, i FROM n`,
      user("ada").id,
      project.id,
      LONG,
    );
    const body = bodyFromProject(database, user("ada"), project.id);
    expect(bytes(body)).toBeLessThanOrEqual(TEMPLATE_BODY_BYTES);
    expect(body.todos?.length).toBeGreaterThan(5);
    expect(saveTemplate(database, user("ada"), { name: "from the harbour", body }).body.todos).toHaveLength(body.todos?.length ?? 0);
  });

  it("is listed with as many others as fit, the ones changed last, in name order", async () => {
    const { fill, call } = await team();
    fill(
      40,
      `INSERT INTO project_templates (id, name, description, body, created_by, created_at, updated_at)
       SELECT 'tpl' || i, 'template ' || printf('%03d', 100 - i), NULL, ?, NULL, i, i FROM n`,
      JSON.stringify(heavy(8)),
    );
    const answer = await call(TEAM_METHODS.templatesList, {});
    const templates = answer["templates"] as { id: string; name: string }[];
    expect(bytes(answer)).toBeLessThan(ANSWER_BYTES_LIMIT);
    expect(templates.length).toBeGreaterThan(2);
    expect(templates.length).toBeLessThan(40);
    expect(templates[0]?.id).toBe("tpl40");
    expect(templates.map((template) => template.name)).toEqual(templates.map((template) => template.name).sort());
  });
});
