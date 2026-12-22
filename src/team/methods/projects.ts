/**
 * The projects and the people, over a session.
 *
 * Everything a Studio installation asks a server about its projects is here, and
 * it is here rather than behind a request of its own because a session is how
 * Studio finds out that a list changed. Reading over the socket means the read
 * and the event that invalidates it come down one connection in order, so there
 * is no window in which a client has asked, been told the answer, and missed the
 * event that arrived in between.
 *
 * What a project and an account look like in an answer is not composed here:
 * `projectBody` and `memberBody` are imported, because two functions building the
 * same JSON is how a field comes to exist on one path and not another.
 */
import {
  eachProject,
  findProject,
  forgetProject,
  type ProjectRecord,
} from "../../projects/registry.js";
import {
  findProjectMember,
  isProjectArea,
  listProjectMembers,
  PROJECT_AREAS,
  ownerCount,
  PROJECT_ROLES,
  projectAudience,
  projectRole,
  removeProjectMember,
  setProjectMember,
  visibleProjectIds,
  type ProjectArea,
  type ProjectRole,
} from "../../projects/members.js";
import { countUsers, eachUser, findUser, type UserRecord } from "../../identity/users.js";
import { NOT_READ_YET } from "../../teamview.js";
import { mayRemoveProject, memberBody, projectBody, projectMemberBody } from "../../projects/answers.js";
import { makeOrAdoptProject } from "../../projects/create.js";
import { deleteForever, deletionTarget } from "../../projects/delete.js";
import { revisionAuthor } from "../../collab/activity.js";
import { findTemplate } from "../../collab/templates.js";
import { applyAndAnnounce } from "./planning.js";
import { setVersionRoles, versionsOf } from "../../authority/versions.js";
import { storedProjectCreators, storedProjectDeleters } from "../../identity/settings.js";
import { isOperator, isProjectCreator } from "../../identity/users.js";
import { recordDecision } from "../../identity/audit.js";
import { buildLimitBytes, storageView } from "../../collab/builds.js";
import {
  boundedCount,
  flag,
  MethodError,
  oneOf,
  optionalText,
  paramsObject,
  projectVisible,
  requiredText,
  type MethodContext,
  type TeamMethod,
} from "../methods.js";
import {
  PAGE_BYTES_LIMIT,
  projectMembersTopic,
  projectTopic,
  TEAM_METHODS,
  TEAM_PERMISSION_TEMPLATES,
  teamPermissionTemplate,
  TOPIC_PROJECTS,
  type TeamProjectMembersEvent,
  type TeamProjectsEvent,
  type TeamVersionRole,
} from "../protocol.js";

/** The most an id may be, which is more than any id this server issues. */
const ID_LIMIT = 128;

/** The most a project name may be. The name pattern caps it tighter; this is the gross bound. */
const NAME_LIMIT = 128;

/** The most a project description may be: a line about the project, not a document. */
const DESCRIPTION_LIMIT = 4 * 1024;
const TITLE_LIMIT = 80;

/** The most a username may be, which is more than the username pattern admits. */
const USERNAME_LIMIT = 64;

const TEMPLATE_LIMIT = 64;

/** The most a client id may be. Long enough for a UUID and a word, short of a payload. */
const CLIENT_ID_LIMIT = 128;

/**
 * What somebody is told who names, for a new project, a repository this server
 * already has that is not theirs to take.
 *
 * It says whose act bringing a project back is, and nothing about the
 * repository beyond that: the caller knew its id, and is told neither what it
 * is called nor that there is anything in it.
 */
const REPOSITORY_NOT_YOURS =
  "a repository of that id is already on this server; if it belongs to a project that was taken off " +
  "the list, bringing that project back is done by this server's operators";

/**
 * What `projects.delete` answers anybody but an operator who names a repository by its id and is
 * not answered about a project they can see: the id is, as far as they are told, on nobody's
 * list. One sentence for a repository that really is on no list, an id that names nothing, and a
 * project they have no role in, so that the three cannot be told apart.
 */
const LEFTOVER_IS_THE_OPERATORS = "a repository that is on no project's list is deleted by this server's operators";

/** How many revisions a page of history holds when it is not asked for a number. */
const DEFAULT_HISTORY_LIMIT = 20;

/**
 * The most revisions one page may hold.
 *
 * Each one costs a read of its metadata, so a page is a bounded amount of work
 * rather than however much a client asked for. Somebody wanting the whole of a
 * long history pages through it, which is what the cursor is for.
 *
 * **It bounds how much work, never how large the answer.** A revision carries
 * the message it was pushed with, which is a string out of a repository and not
 * a column this server bounds, so the count multiplied out has no figure at all.
 * That is what the byte ceiling beside it is for, and the reader stops at
 * whichever of the two is reached first.
 */
const MAXIMUM_HISTORY_LIMIT = 100;

/**
 * The most rows either of the two whole-answer lists here carries.
 *
 * `projects.list` and `members.list` answer with what is on this server rather
 * than with a page of it, and both grow with a deployment rather than with a
 * request. The rows are small, which is why nobody has minded, but "small rows"
 * is not a bound: a project carries a description of up to four kilobytes and
 * the last commit message this server read out of its repository, and neither
 * this server nor the count of projects on it says how many.
 *
 * **They are bounded and not paged, and that is the decision worth stating.**
 * Paging is the consistent answer and it is the wrong one here. A cursor is only
 * a bound if every client honours it, and a client that reads these lists whole
 * today — Studio does — would go on drawing the first page and quietly call it
 * the whole server. A ceiling with a count beside it costs that client nothing
 * and tells it the truth: `total` is what this server holds, and a list shorter
 * than `total` was cut. Neither list has a "next page" gesture behind it either;
 * one draws a picker and the other puts a name beside a piece of work, and both
 * are read in one go.
 *
 * A thousand of either, because a deployment past that is far past what one
 * Team server is for, and because it bounds the fields around the rows that
 * PAGE_BYTES_LIMIT does not weigh. The byte ceiling is what actually binds for a
 * list of long descriptions; this catches a deployment with a great many short
 * ones.
 */
const MAXIMUM_ROWS = 1000;

/**
 * As much of a list as one answer holds, and how many there are in all.
 *
 * Composed a row at a time and stopped at the ceiling, rather than composed
 * whole and cut down: the rows past the budget are never built, and for a
 * project that means the reading behind it is never looked up and for an account
 * it means the query for its groups is never made. Weighed on what was composed
 * rather than on the database row, because part of a project's answer — the head
 * revision and the message on it — comes out of a repository rather than out of
 * the table.
 */
function within<Row, Body>(rows: Iterable<Row>, compose: (row: Row) => Body): Body[] {
  const answer: Body[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (answer.length === MAXIMUM_ROWS) {
      break;
    }
    const body = compose(row);
    // The first row goes on whatever it weighs, for the reason every page on
    // this server admits its first: an answer that could come back empty would
    // leave a reader with nothing and no way past it.
    const weight = Buffer.byteLength(JSON.stringify(body), "utf-8");
    if (answer.length > 0 && bytes + weight > PAGE_BYTES_LIMIT) {
      break;
    }
    bytes += weight;
    answer.push(body);
  }
  return answer;
}

/**
 * Say a project appeared or went.
 *
 * The list moves for whoever holds the `projects` topic; a project going is said
 * on its own topic too, because anybody watching it is watching something that is
 * not there any more, and telling them beats a screen that just goes quiet.
 *
 * Announced from the method rather than from the registry, because the registry
 * is also written by the CLI and by loreserver adopting a repository — and an
 * announcement is about a decision somebody made, not about a row.
 *
 * Told only to `audience` — the project's members and the operators — because
 * the list it changes is only theirs. A project being forgotten takes its rows
 * with it, so the caller reads the audience before the project goes.
 */
function announceProjects(
  context: MethodContext,
  event: TeamProjectsEvent,
  audience: ReadonlySet<string>,
): void {
  context.publish(TOPIC_PROJECTS, event, audience);
  if (event.kind === "project-forgotten") {
    context.publish(projectTopic(event.project), event, audience);
  }
}

/** A project the caller can see, by id or name, or a not-found refusal. */
function visibleProject(context: MethodContext, reference: string): ProjectRecord {
  const project = findProject(context.options.database, reference);
  if (project === undefined || !projectVisible(context, project.id)) {
    throw new MethodError("not-found", "there is no project of that id on this server");
  }
  return project;
}

/** Refuse anybody who is not an owner of the project (operators are owners of every one). */
export function requireOwner(context: MethodContext, project: ProjectRecord, doing: string): void {
  if (projectRole(context.options.database, project.id, context.user) !== "owner") {
    throw new MethodError("refused", `only an owner of this project may ${doing}`);
  }
}

/** Whether the caller may make a project, as `project.create_by` stands now. */
export function mayCreateProjects(context: Pick<MethodContext, "options" | "user">): boolean {
  switch (storedProjectCreators(context.options.database)) {
    case "everyone":
      return true;
    case "creators":
      return isProjectCreator(context.user.groups);
    case "admins":
      return isOperator(context.user.groups);
  }
}

/** The `areas` of a member call: a list of area names, null for all, or absent to keep them. */
export function areasParam(read: Record<string, unknown>): readonly ProjectArea[] | null | undefined {
  const value = read["areas"];
  if (value === undefined || value === null) {
    return value;
  }
  if (!Array.isArray(value) || !value.every(isProjectArea)) {
    throw new MethodError("bad-params", "areas is a list of story, characters, assets, ui, localization and config, or null");
  }
  return value;
}

/**
 * What a call grants: a permission `template`, or a `role` and its `areas`
 * (see {@link areasParam}). Never both, so a call cannot say two things.
 */
export function grantParam(
  read: Record<string, unknown>,
  fallbackRole?: ProjectRole,
): { role: ProjectRole; areas: readonly ProjectArea[] | null | undefined; template?: string } {
  const id = optionalText(read, "template", TEMPLATE_LIMIT);
  if (id === undefined) {
    return { role: oneOf(read, "role", PROJECT_ROLES, fallbackRole), areas: areasParam(read) };
  }
  if (read["role"] !== undefined || read["areas"] !== undefined) {
    throw new MethodError("bad-params", "name a template, or a role and areas, and not both");
  }
  const template = teamPermissionTemplate(id);
  if (template === undefined) {
    const known = TEAM_PERMISSION_TEMPLATES.map((entry) => entry.id).join(", ");
    throw new MethodError("bad-params", `${id} is not a permission template; it is one of ${known}`);
  }
  return {
    role: template.role,
    // An editor template naming no areas is every area, said as null so a
    // narrower list held before is widened rather than kept.
    areas: template.role === "editor" ? (template.areas ?? null) : undefined,
    template: template.id,
  };
}

/** Whether a member's stored areas already say what a call asks for. */
function sameAreas(stored: readonly ProjectArea[] | undefined, asked: readonly ProjectArea[] | null): boolean {
  const all = (list: readonly ProjectArea[] | null | undefined) => list === null || list === undefined || new Set(list).size === PROJECT_AREAS.length;
  if (all(stored) || all(asked)) {
    return all(stored) && all(asked);
  }
  const a = new Set(stored);
  const b = new Set(asked);
  return a.size === b.size && [...a].every((area) => b.has(area));
}

/** The account a member method names, by username. */
export function namedAccount(context: MethodContext, read: Record<string, unknown>): UserRecord {
  const username = requiredText(read, "username", USERNAME_LIMIT);
  const user = findUser(context.options.database, username);
  if (user === undefined) {
    throw new MethodError("not-found", `there is no account called ${username} on this server`);
  }
  return user;
}

/**
 * Refuse to leave a project with no owner of its own.
 *
 * The operators would still own it, so nobody would be locked out; but a
 * project whose last owner demoted themselves by mistake would need an operator
 * to put it right, and refusing here costs the owner one call to promote
 * somebody first.
 */
export function keepAnOwner(context: MethodContext, project: ProjectRecord, user: UserRecord): void {
  const current = findProjectMember(context.options.database, project.id, user.id);
  if (current?.role === "owner" && ownerCount(context.options.database, project.id) <= 1) {
    throw new MethodError(
      "refused",
      `${user.username} is this project's only owner; make somebody else an owner first`,
    );
  }
}

/** Say who belongs changed: on the project's members topic, and to the account it is about. */
export function announceMembers(
  context: MethodContext,
  project: ProjectRecord,
  event: TeamProjectMembersEvent,
  user: UserRecord,
): void {
  context.publish(projectMembersTopic(project.id), event, projectAudience(context.options.database, project.id));
  const changed: TeamProjectsEvent = { kind: "project-access-changed", project: project.id };
  context.publish(TOPIC_PROJECTS, changed, new Set([user.id]));
}

/** Tell everybody who sees a project that its row changed, so lists redraw. */
function announceProjectChange(context: MethodContext, projectId: string): void {
  const event: TeamProjectsEvent = { kind: "project-access-changed", project: projectId };
  context.publish(TOPIC_PROJECTS, event, projectAudience(context.options.database, projectId));
}

/**
 * Archive a project, or bring it back.
 *
 * An archived project is read-only through this server: every method that
 * changes it is refused (see gateCall in session.ts) until an owner restores it.
 */
function setArchived(context: MethodContext, params: unknown, archived: boolean): { project: unknown } {
  const project = visibleProject(context, requiredText(paramsObject(params), "project", ID_LIMIT));
  requireOwner(context, project, archived ? "archive it" : "restore it");
  const database = context.options.database;
  if ((project.archivedAt !== undefined) !== archived) {
    database.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(archived ? Date.now() : null, project.id);
    recordDecision(database, {
      username: context.user.username,
      resource: `project:${project.name}`,
      allowed: true,
      detail: archived ? "archived" : "restored",
    });
    announceProjectChange(context, project.id);
  }
  const updated = findProject(database, project.id) ?? project;
  return { project: projectBody(context.options, updated, context.user) };
}

export function projectMethods(): TeamMethod[] {
  return [
    {
      name: TEAM_METHODS.projectsList,
      // Announced under `session` rather than a capability of its own: a server
      // with the socket and no projects list would be a server with a socket
      // and nothing to say.
      capability: "session",
      handle: (params: unknown, context: MethodContext) => {
        // The projects the caller has a role in, or every one for an operator.
        const visible = visibleProjectIds(context.options.database, context.user);
        // Archived projects are left out unless asked for: they are finished, not gone.
        const includeArchived = params !== undefined && params !== null && flag(paramsObject(params), "includeArchived", false);
        return {
          projects: within(
            onlyVisible(eachProject(context.options.database), visible, includeArchived),
            (project) => projectBody(context.options, project, context.user),
          ),
          // What the caller may see, whatever the ceiling above left out. A list
          // shorter than this was cut, and saying so is the whole of what a
          // client is owed in place of a cursor it would have had to learn.
          total: visible.size,
          // Whether the caller may make one, as `project.create_by` stands now,
          // so a client offers the button only to somebody it would work for.
          mayCreate: mayCreateProjects(context),
        };
      },
    },
    {
      name: TEAM_METHODS.projectsGet,
      capability: "session",
      handle: (params: unknown, context: MethodContext) => {
        // By id or by name: a client has both in front of it - the id every row
        // carries, and the name the remote address ends with - and neither is more
        // correct than the other.
        const project = visibleProject(context, requiredText(paramsObject(params), "project", ID_LIMIT));
        // The project file, read out of the repository and therefore the part that
        // may be absent. A file this server could not make sense of degrades to
        // `readable: false` with a sentence, never a refusal - and so does one
        // whose first clone has not landed.
        const read = context.options.readings?.get(project.id) ?? NOT_READ_YET;
        return { project: projectBody(context.options, project, context.user), file: read.file };
      },
    },
    {
      name: TEAM_METHODS.projectsHistory,
      capability: "session",
      handle: async (params: unknown, context: MethodContext) => {
        const read = paramsObject(params);
        const project = visibleProject(context, requiredText(read, "project", ID_LIMIT));
        const readings = context.options.readings;
        if (readings?.revisions === undefined) {
          // A build that reads no repositories has no history to page. An empty
          // page rather than a refusal a client can do nothing about; such a build
          // leaves `project-history` out of its capabilities, so a client that read
          // them does not ask.
          return { revisions: [] };
        }
        const limit = boundedCount(read, "limit", DEFAULT_HISTORY_LIMIT, MAXIMUM_HISTORY_LIMIT);
        // Opaque to the client: the cursor is a revision id this server handed
        // back, passed straight through to the reader.
        const cursor = optionalText(read, "cursor", ID_LIMIT);
        // Called on the reader rather than through a reference lifted off it. The
        // reader is a class whose `revisions` keeps a set of the projects a read is
        // inside of, and a copy of the method called on its own has no `this` to
        // find that set on - which every object-literal stand-in in a test does
        // have, so a detached call answers in the suite and throws on every real
        // server.
        const page = await readings.revisions(project.id, {
          limit,
          // The byte ceiling every other list here is held to, and the one this
          // answer needs most: a revision carries the message somebody wrote
          // when they pushed it, which comes out of a repository and is bounded
          // by nothing this server writes. The reader stops at whichever of the
          // two comes first and never reads the revisions past it.
          limitBytes: PAGE_BYTES_LIMIT,
          ...(cursor === undefined ? {} : { before: cursor }),
        });
        if (page === undefined) {
          // Team has no checkout of this project to read yet. That is "not read",
          // which a row's absent history already says, rather than "no revisions"
          // - so an empty page and no cursor, never a nought a reader would draw
          // as an emptied project.
          return { revisions: [] };
        }
        const last = page.revisions.at(-1);
        // A version the project authority wrote is committed under the account the server reads
        // as; what it knows about who saved it and whose edits it holds goes beside it.
        const versions = versionsOf(context.options.database, project.id, page.revisions.map((revision) => revision.id));
        return {
          revisions: page.revisions.map((revision) => {
            const version = versions.get(revision.id);
            const { by: _written, ...rest } = revision;
            const by = revisionAuthor(context.options.database, project.id, revision);
            return { ...rest, ...(by === undefined ? {} : { by }), ...(version === undefined ? {} : { version }) };
          }),
          // Where to carry on from, present only when a page follows this one.
          // The last revision's id rather than the `<updatedAt>:<id>` a thread
          // list pages by: a revision has no updated-at that is always there to
          // pair with, and its id is the stable key the reader already finds
          // positions from.
          ...(page.more && last !== undefined ? { cursor: last.id } : {}),
        };
      },
    },
    {
      name: TEAM_METHODS.projectsCreate,
      capability: "session",
      handle: async (params: unknown, context: MethodContext) => {
        const read = paramsObject(params);
        if (!mayCreateProjects(context)) {
          throw new MethodError(
            "refused",
            storedProjectCreators(context.options.database) === "admins"
              ? "on this server, projects are made by its operators"
              : "on this server, projects are made by the accounts its operators allow to",
          );
        }
        const name = requiredText(read, "name", NAME_LIMIT);
        const description = optionalText(read, "description", DESCRIPTION_LIMIT);
        const repositoryId = optionalText(read, "repositoryId", ID_LIMIT);
        const clientId = optionalText(read, "clientId", CLIENT_ID_LIMIT);
        const template = optionalText(read, "template", ID_LIMIT);
        if (template !== undefined && findTemplate(context.options.database, template) === undefined) {
          throw new MethodError("not-found", "there is no template of that id");
        }

        // Bringing back a project that was taken off the list is an operator's
        // act. Asked once, here, and handed on: it decides whether an adoption
        // is checked against loreserver's store and what a conflict may say.
        const operator = isOperator(context.user.groups);

        // The one call that makes or adopts a project: it writes the row before it
        // asks loreserver and rolls the row back if loreserver refuses, adopts
        // rather than creates when a repository id is given, and hands back the row
        // a repeat already made rather than a second one.
        const result = await makeOrAdoptProject(context.options, context.user, {
          name,
          ...(description === undefined ? {} : { description }),
          ...(repositoryId === undefined ? {} : { repositoryId }),
          ...(clientId === undefined ? {} : { clientId }),
          mayBringBack: operator,
        });

        switch (result.kind) {
          case "invalid-repository-id":
            throw new MethodError(
              "bad-params",
              "a repository id is thirty-two hexadecimal characters",
            );
          case "invalid-name":
            throw new MethodError("bad-params", result.message);
          case "repository-taken":
            // To somebody with no role in that project it is not a project they can be told of:
            // they are answered what a repository on nobody's list answers them, which is all
            // that this id is to them - taken, and not theirs to record.
            if (!projectVisible(context, result.repositoryId)) {
              throw new MethodError("conflict", REPOSITORY_NOT_YOURS);
            }
            throw new MethodError(
              "conflict",
              `the repository ${result.repositoryId} is already a project on this server`,
            );
          case "repository-held":
            throw new MethodError("conflict", REPOSITORY_NOT_YOURS);
          case "repository-unchecked":
            // Not adopted, because nothing said the repository was nobody's. The
            // reason is loreserver's own, or this server's about asking it, and
            // goes to the operator's log as every other server's refusal does.
            throw new MethodError(
              "unavailable",
              `this server could not ask whether that repository is already in its store, so it was not recorded: ${result.message}`,
            );
          case "name-taken":
            throw new MethodError("conflict", result.message);
          case "name-held":
            // A repository by this name is in loreserver's store and on nobody's
            // list. For an operator the id is said in this server's own words,
            // in parentheses, so that the console can offer the two ways out:
            // record it again (`repositoryId`), or delete it for good
            // (`projects.delete`). Both are an operator's, so nobody else is
            // handed the id: it names a repository they have no place in.
            if (!operator) {
              throw new MethodError(
                "conflict",
                `the name ${name} is still held on this server by a project that was taken off its list; ` +
                  "an operator can bring that project back, or delete it for good to free the name",
              );
            }
            throw new MethodError(
              "conflict",
              result.repositoryId === undefined
                ? `the name ${name} is still held by a repository on this server that is on no project's list: ${result.message}`
                : `the name ${name} is still held by the repository of a project taken off this server's list (repository ${result.repositoryId}). ` +
                    "Record it again with that repository id to bring the project back, or delete it for good to free the name",
            );
          case "repository-refused":
            // loreserver would not make the repository, and the row was rolled
            // back. The other server is what refused, so its sentence is carried
            // through for the operator's log rather than swallowed as a fault of
            // this one.
            throw new MethodError("unavailable", result.message);
          case "repeat":
            // The create already happened; this is the project it made. Nothing
            // changed, so - like every idempotent write here - nothing is
            // announced.
            return { project: projectBody(context.options, result.project, context.user) };
          case "made": {
            announceProjects(
              context,
              { kind: "project-created", project: result.project.id },
              projectAudience(context.options.database, result.project.id),
            );
            // The project is made either way; a template that could not be put in is said, not thrown.
            let applied: ReturnType<typeof applyAndAnnounce> | { error: string } | undefined;
            if (template !== undefined) {
              try {
                applied = applyAndAnnounce(context, template, result.project.id);
              } catch (error) {
                applied = { error: error instanceof Error ? error.message : String(error) };
              }
            }
            return { project: projectBody(context.options, result.project, context.user), ...(applied === undefined ? {} : { template: applied }) };
          }
        }
      },
    },
    {
      name: TEAM_METHODS.projectsForget,
      capability: "session",
      handle: (params: unknown, context: MethodContext) => {
        // By id or by name: a client holding a stray row has both, and neither is
        // more correct than the other.
        const reference = requiredText(paramsObject(params), "project", ID_LIMIT);
        const found = findProject(context.options.database, reference);
        // A project the caller cannot see is, to them, one that is not there.
        const project = found !== undefined && projectVisible(context, found.id) ? found : undefined;
        if (project === undefined) {
          // Idempotent, and this is the whole of it: a project that is already
          // gone is the state the caller asked for, so a second forget - or one
          // after somebody else's - is an empty object rather than a refusal.
          return {};
        }
        // Only an owner (or an operator, who owns every project) may take a
        // project off the list: it takes every member's access with it.
        if (!mayRemoveProject(context.options, context.user, projectRole(context.options.database, project.id, context.user))) {
          throw new MethodError(
            "refused",
            storedProjectDeleters(context.options.database) === "admins"
              ? "on this server, projects are removed by its operators"
              : "only an owner of this project may remove it from the list",
          );
        }
        // Read before the row goes, because the member rows go with it.
        const audience = projectAudience(context.options.database, project.id);
        // The row goes; the repository does not. loreserver keeps the store and
        // every revision in it, exactly as they were - forgetting is this
        // server's list forgetting a project, not a way of destroying one.
        forgetProject(context.options.database, project.id);
        // The reading is dropped too, so a re-registration of that repository id
        // does not inherit a history read while the stray row sat on the list.
        context.options.readings?.forget?.(project.id);
        // The known gap this closes: the gRPC delete path does not publish this,
        // so a project forgotten another way left connected clients on a stale
        // list. Said on the list's topic and the project's own, the second
        // because anybody holding it is watching something that is not there.
        announceProjects(context, { kind: "project-forgotten", project: project.id }, audience);
        // An object rather than null: a method with nothing to report says {}.
        return {};
      },
    },
    {
      name: TEAM_METHODS.projectsDelete,
      capability: "session",
      handle: async (params: unknown, context: MethodContext) => {
        const read = paramsObject(params);
        // The name always, typed by the person as their confirmation; the
        // repository id as well for a repository that is on no list.
        const name = requiredText(read, "name", NAME_LIMIT);
        const repositoryId = optionalText(read, "repositoryId", ID_LIMIT);
        const database = context.options.database;
        const target = deletionTarget(database, { name, ...(repositoryId === undefined ? {} : { repositoryId }) });
        // What naming nothing answers this caller. By name alone, that there is no such project.
        // With a repository id it is the answer an id on nobody's list gets, since that is what
        // an id naming nothing looks like from here: an operator is told there is no such
        // repository once loreserver has been asked, and anybody else that a repository on no
        // list is the operators' to delete.
        //
        // ⚠ Every answer below about a project the caller has no role in has to be this one.
        // With an id in hand there were three that were not: the project's name, given its id;
        // that a name was a project's, given any id; and "no project called that" for the pair,
        // which an id naming nothing never answers.
        const nothingThere = (): MethodError =>
          repositoryId === undefined || isOperator(context.user.groups)
            ? new MethodError("not-found", `there is no project called ${name} on this server`)
            : new MethodError("refused", LEFTOVER_IS_THE_OPERATORS);
        switch (target.kind) {
          case "invalid-repository-id":
            throw new MethodError("bad-params", "a repository id is thirty-two hexadecimal characters");
          case "not-found":
            throw nothingThere();
          case "name-mismatch":
            // The id is a project's, under another name: said only to somebody who can see it.
            if (repositoryId === undefined || !projectVisible(context, repositoryId.toLowerCase())) {
              throw nothingThere();
            }
            throw new MethodError("bad-params", `that repository is called ${target.actual}, not ${name}`);
          case "name-taken":
            if (!projectVisible(context, target.project.id)) {
              throw nothingThere();
            }
            throw new MethodError("conflict", `${name} is a project on this server's list, under another repository`);
          case "project":
            // A project the caller cannot see is, to them, not there.
            if (!projectVisible(context, target.project.id)) {
              throw nothingThere();
            }
            // Whoever may take it off the list may delete it: the owners, or the
            // operators alone where `project.delete_by` says so.
            if (!mayRemoveProject(context.options, context.user, projectRole(database, target.project.id, context.user))) {
              throw new MethodError(
                "refused",
                storedProjectDeleters(database) === "admins"
                  ? "on this server, projects are deleted by its operators"
                  : "only an owner of this project may delete it",
              );
            }
            break;
          case "leftover":
            // Nobody owns a repository that is on no list, so the operators decide.
            if (!isOperator(context.user.groups)) {
              throw new MethodError("refused", LEFTOVER_IS_THE_OPERATORS);
            }
            break;
        }

        // Read before the row goes, because the member rows go with it.
        const audience = target.kind === "project" ? projectAudience(database, target.project.id) : new Set<string>();
        const result = await deleteForever(context.options, context.user, target);
        switch (result.kind) {
          case "no-repository":
            throw new MethodError("not-found", "there is no repository of that id on this server");
          case "name-mismatch":
            throw new MethodError("bad-params", `that repository is called ${result.actual}, not ${name}`);
          case "repository-refused":
            throw new MethodError("unavailable", result.message);
          case "deleted":
            recordDecision(database, {
              username: context.user.username,
              resource: `project:${result.name}`,
              allowed: true,
              detail: result.alreadyGone ? "deleted; its repository was already gone" : `deleted with its repository ${result.repositoryId}`,
            });
            // loreserver's `DeleteResource` normally took the row away and told
            // everybody; where it had not by the time loreserver answered, this
            // does what that path does.
            if (result.forgotHere) {
              context.options.readings?.forget?.(result.repositoryId);
              if (target.kind === "project") {
                announceProjects(context, { kind: "project-forgotten", project: result.repositoryId }, audience);
              }
            }
            return { deleted: { name: result.name, repositoryId: result.repositoryId } };
        }
      },
    },
    {
      name: TEAM_METHODS.projectsMembersList,
      capability: "session",
      handle: (params: unknown, context: MethodContext) => {
        const project = visibleProject(context, requiredText(paramsObject(params), "project", ID_LIMIT));
        const bodies = listProjectMembers(context.options.database, project.id)
          .map((member) => projectMemberBody(context.options, member))
          .filter((body) => body !== undefined);
        return {
          members: within(bodies, (body) => body),
          total: bodies.length,
          // The caller's own role, which for an operator without a row is
          // owner and is in no row above.
          role: projectRole(context.options.database, project.id, context.user),
        };
      },
    },
    {
      name: TEAM_METHODS.projectsMembersSet,
      capability: "session",
      handle: (params: unknown, context: MethodContext) => {
        const read = paramsObject(params);
        const project = visibleProject(context, requiredText(read, "project", ID_LIMIT));
        requireOwner(context, project, "change who belongs to it");
        const user = namedAccount(context, read);
        const { role, areas } = grantParam(read);
        const database = context.options.database;
        const before = findProjectMember(database, project.id, user.id);
        if (before?.role === role && (areas === undefined || role !== "editor" || sameAreas(before.areas, areas))) {
          // Already so. Nothing changed, so - like every idempotent write here -
          // nothing is announced.
          return { member: projectMemberBody(context.options, before) };
        }
        if (role !== "owner") {
          keepAnOwner(context, project, user);
        }
        const member = setProjectMember(database, {
          projectId: project.id,
          userId: user.id,
          role,
          addedBy: context.user.id,
          ...(areas === undefined ? {} : { areas }),
        });
        // An editor whose areas narrowed may no longer open the repository, and
        // one whose widened now may: whatever its sessions hold is judged again.
        context.recheck?.(user.id);
        const body = projectMemberBody(context.options, member);
        if (body !== undefined) {
          announceMembers(context, project, { kind: "member-set", member: body }, user);
        }
        return { member: body };
      },
    },
    {
      name: TEAM_METHODS.projectsMembersRemove,
      capability: "session",
      handle: (params: unknown, context: MethodContext) => {
        const read = paramsObject(params);
        const project = visibleProject(context, requiredText(read, "project", ID_LIMIT));
        requireOwner(context, project, "change who belongs to it");
        const user = namedAccount(context, read);
        keepAnOwner(context, project, user);
        if (!removeProjectMember(context.options.database, project.id, user.id)) {
          // Not a member is the state the caller asked for.
          return {};
        }
        announceMembers(context, project, { kind: "member-removed", username: user.username }, user);
        // Whatever that account's sessions hold on this project is taken back
        // now rather than at their next call. An operator loses nothing: they
        // own every project with or without a row.
        context.recheck?.(user.id);
        return {};
      },
    },
    {
      name: TEAM_METHODS.projectsUpdate,
      capability: "session",
      handle: (params: unknown, context: MethodContext) => {
        const read = paramsObject(params);
        const project = visibleProject(context, requiredText(read, "project", ID_LIMIT));
        requireOwner(context, project, "change its settings");
        // The name is not changed here: it is part of the address every clone of the project
        // reaches its repository at, so renaming it would leave every Studio pointing nowhere.
        if (read["name"] !== undefined) {
          throw new MethodError("bad-params", "a project's name is part of its repository's address and is not changed");
        }
        const description = optionalText(read, "description", DESCRIPTION_LIMIT);
        // The title is what people see; the name stays the address. Empty clears it.
        const title = optionalText(read, "title", TITLE_LIMIT);
        const role = (field: string): TeamVersionRole | undefined => {
          const value = read[field];
          if (value === undefined) return undefined;
          if (value !== "editor" && value !== "owner") {
            throw new MethodError("bad-params", `${field} is editor or owner`);
          }
          return value;
        };
        const saveRole = role("saveRole");
        const restoreRole = role("restoreRole");
        const database = context.options.database;
        if (description !== undefined) {
          database.prepare("UPDATE projects SET description = ? WHERE id = ?").run(description, project.id);
        }
        if (title !== undefined) {
          const cleaned = title.trim();
          database.prepare("UPDATE projects SET title = ? WHERE id = ?").run(cleaned === "" ? null : cleaned, project.id);
        }
        setVersionRoles(database, project.id, {
          ...(saveRole === undefined ? {} : { save: saveRole }),
          ...(restoreRole === undefined ? {} : { restore: restoreRole }),
        });
        const updated = findProject(database, project.id) ?? project;
        if (title !== undefined) announceProjectChange(context, project.id);
        return { project: projectBody(context.options, updated, context.user) };
      },
    },
    {
      name: TEAM_METHODS.projectsArchive,
      capability: "archive",
      handle: (params: unknown, context: MethodContext) => setArchived(context, params, true),
    },
    {
      name: TEAM_METHODS.projectsRestore,
      capability: "archive",
      handle: (params: unknown, context: MethodContext) => setArchived(context, params, false),
    },
    {
      name: TEAM_METHODS.projectsStorage,
      capability: "storage",
      handle: (params: unknown, context: MethodContext) => {
        const project = visibleProject(context, requiredText(paramsObject(params), "project", ID_LIMIT));
        return {
          storage: storageView(context.options.database, project.id),
          buildLimitBytes: buildLimitBytes(context.options.database),
        };
      },
    },
    {
      name: TEAM_METHODS.membersList,
      capability: "session",
      handle: (_params: unknown, context: MethodContext) => ({
        // Disabled accounts included: somebody who wrote half a history and then
        // left is still the person that history names.
        members: within(eachUser(context.options.database), (user) => memberBody(user)),
        /** Every account this server has, whatever the ceiling above left out. */
        total: countUsers(context.options.database),
      }),
    },
  ];
}

/** The projects in a sequence that the caller may see, in the same order. */
function* onlyVisible(projects: Iterable<ProjectRecord>, visible: ReadonlySet<string>, includeArchived = true): Generator<ProjectRecord> {
  for (const project of projects) {
    if (visible.has(project.id) && (includeArchived || project.archivedAt === undefined)) {
      yield project;
    }
  }
}
