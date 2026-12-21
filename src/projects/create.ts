/**
 * How a project comes to exist on this server.
 *
 * One implementation, separate from whatever reports it, because the ordering in
 * it is what makes publishing work and a second copy of it would be a second set
 * of orderings to keep right.
 */
import { mintToken } from "../identity/tokens.js";
import { ADMIN_ROLE, findUserById, isOperator, type UserRecord } from "../identity/users.js";
import { TEAM_METHODS } from "../team/protocol.js";
import { mintingConfig, type TeamService } from "../team/service.js";
import { seedProjectMembers } from "./members.js";
import {
  createProject,
  findProjectById,
  findProjectByClientId,
  forgetProject,
  InvalidProjectNameError,
  isRepositoryId,
  newProjectId,
  type ProjectRecord,
} from "./registry.js";
import { loreserverUrl, repositoryCreate, repositoryGet } from "./repository.js";
import { GrpcCallError } from "../grpc/client.js";
import { GRPC_NOT_FOUND } from "../grpc/status.js";

/** gRPC's ALREADY_EXISTS, the status loreserver refuses a taken name with. */
const ALREADY_EXISTS = 6;

/**
 * The id of the repository already holding a name, out of loreserver's refusal.
 *
 * loreserver 0.8.6 says "Repository <name> already exist with id <id> which does
 * not match <ours>": the one thirty-two-hex-digit id in it that is not the one
 * asked for. Read here because there is no other way to learn it — a repository
 * this server has no row for is, to every other loreserver call, not found.
 * Nothing is done with it on the strength of this alone: deleting it first
 * looks it up by id and checks it carries the name (./delete.ts), so a sentence
 * reworded one day leaves an id that fails that check, or none, and never
 * deletes the wrong repository.
 */
export function heldBy(message: string, asked: string): string | undefined {
  const ids = [...message.toLowerCase().matchAll(/\b[0-9a-f]{32}\b/g)].map((match) => match[0]).filter((id) => id !== asked);
  return ids.length === 1 ? ids[0] : undefined;
}

/**
 * The outcome of trying to make a project, apart from how the answer is carried.
 *
 * Every way a create can end, said once and separately from how it is reported,
 * so that how a project comes to exist is one piece of code rather than one per
 * caller. What a caller does with each outcome — which error code it raises,
 * what it announces and on which topic — is the caller's.
 */
export type ProjectCreation =
  | {
      readonly kind: "made";
      readonly project: ProjectRecord;
      readonly adopted: boolean;
      /**
       * The branch loreserver named, present only where loreserver was asked.
       *
       * An adoption asks it for nothing, so there is nothing here to report: the
       * repository is on the author's own disk with whatever branches they have
       * made, and a default filled in with the name that is usually right would
       * be a claim about a repository nobody looked at.
       */
      readonly defaultBranch?: string;
    }
  /** A create that already happened, so this is the project it made, not a new one. */
  | { readonly kind: "repeat"; readonly project: ProjectRecord }
  | { readonly kind: "invalid-repository-id" }
  | { readonly kind: "repository-taken"; readonly repositoryId: string }
  /**
   * The repository named is already in loreserver's store, on nobody's list,
   * and the caller is not somebody who may bring it back. Nothing was recorded.
   * It carries nothing about the repository on purpose: the caller knew the id
   * and is owed no more than that it was not theirs to take.
   */
  | { readonly kind: "repository-held" }
  /**
   * Whether the repository named is already in loreserver's store could not be
   * found out, so it was not adopted. Nothing was recorded. The message is why
   * the question went unanswered.
   */
  | { readonly kind: "repository-unchecked"; readonly message: string }
  /** The name is not one a project may carry. */
  | { readonly kind: "invalid-name"; readonly message: string }
  /** The name is already in use on this server. */
  | { readonly kind: "name-taken"; readonly message: string }
  /** loreserver would not make the repository; the row was rolled back. */
  | { readonly kind: "repository-refused"; readonly message: string }
  /**
   * loreserver already holds a repository by this name, which this server has
   * no row for: most often one whose project was taken off the list. The row
   * was rolled back. `repositoryId` is that repository's id where loreserver's
   * sentence named one (see {@link heldBy}).
   */
  | { readonly kind: "name-held"; readonly message: string; readonly repositoryId?: string };

/** What a create is asked for. */
export interface ProjectCreationRequest {
  readonly name: string;
  readonly description?: string;
  /** A repository the author already has, to adopt rather than create anew. */
  readonly repositoryId?: string;
  /** What the client called this write, so a repeat of it is not a second project. */
  readonly clientId?: string;
  /**
   * Whether the caller may record again a repository this server's store
   * already holds: an operator over the protocol, and whoever holds the storage
   * root on the command line. Decided by the caller and handed in, because the
   * caller has already asked who this is and a second look here could disagree
   * with the first.
   *
   * Required, with no default, so that a new way of reaching this function has
   * to say which it is. Everybody else may adopt only a repository the store
   * has never heard of, which is what publishing a project is - see
   * {@link storeHolds}.
   */
  readonly mayBringBack: boolean;
}

/**
 * What making a project is done with.
 *
 * The database the row goes in, the keys and the settings the token to
 * loreserver is minted from, and the port loreserver answers on. Written as a
 * `Pick` of {@link TeamService}, on the precedent of src/team/status.ts and for
 * the same reason: the second caller is a command line, which reaches this with
 * a storage root rather than with a running server. It has no health port, no
 * sign-in limiter and no repository reader, and a parameter demanding those
 * would force it to invent them — an invented port inside a struct is
 * indistinguishable from a real one. Nothing below is duplicated for it; both
 * paths call this function, so there is one ordering of "write the row, ask
 * loreserver, roll the row back" rather than two to keep right.
 */
export type ProjectCreationSource = Pick<
  TeamService,
  "database" | "keys" | "config" | "namedLifetimes" | "dataPort"
>;

/**
 * The create key a repeatable create is scoped by.
 *
 * By method as well as the client's id, per the `(account, method, clientId)`
 * rule, so that one client id a caller reused across two different writes cannot
 * be handed the wrong row.
 */
function projectCreateKey(clientId: string): string {
  return `${TEAM_METHODS.projectsCreate}:${clientId}`;
}

/**
 * An operator who can sign in, for this server to ask loreserver a question as.
 *
 * The same thing the project reader falls back to (./refresh.ts): an operator
 * owns every project with or without a row of their own, so theirs is the one
 * token loreserver will answer about a project that has no members yet.
 */
function operatorToAskAs(database: ProjectCreationSource["database"]): UserRecord | undefined {
  const rows = database.prepare("SELECT user_id FROM user_groups WHERE group_name = ?").all(ADMIN_ROLE);
  for (const row of rows) {
    const user = findUserById(database, String(row["user_id"]));
    if (user !== undefined && isOperator(user.groups) && user.disabledAt === undefined && user.deletedAt === undefined) {
      return user;
    }
  }
  return undefined;
}

/**
 * Whether loreserver's store already holds a repository of this id.
 *
 * **Why it is asked.** A project taken off the list leaves its repository in
 * the store (./delete.ts), and the row is all that says who may open it. An
 * adoption writes that row with the caller as owner - so without this question,
 * knowing the id of a forgotten project's repository was enough to become the
 * owner of it and clone every revision. A repository the store has never heard
 * of is the other case, and the ordinary one: it is on the author's own disk,
 * and recording it is what publishing a project is.
 *
 * **How it is asked.** loreserver answers a look-up only about a repository
 * that is a project here, and only to somebody whose role opens it; anything
 * else is "not found", exactly as a repository that is not there is. So the
 * caller has written the row first - **with no members** - and the question is
 * put as an operator, who owns every project without a row of their own. The
 * account that asked for the adoption therefore has no role in the row while
 * the question is open, and that is the point: with the caller as its owner for
 * even that long, a token exchanged in the same moment would open the
 * repository for a quarter of an hour (the data-plane token is not asked about
 * again, see ./service.ts), and the question would be the way in.
 *
 * Anything but a plain "not found" is `unknown`, and the caller refuses on it.
 */
async function storeHolds(
  options: ProjectCreationSource,
  repositoryId: string,
): Promise<{ readonly kind: "present" | "absent" } | { readonly kind: "unknown"; readonly message: string }> {
  const operator = operatorToAskAs(options.database);
  if (operator === undefined) {
    return { kind: "unknown", message: "this server has no operator who can sign in to ask as" };
  }
  // The repository lifetime: handed to loreserver for this one call and dropped.
  const token = mintToken(operator, options.keys.signingKey, mintingConfig(options), { purpose: "repository" }).token;
  try {
    await repositoryGet({ url: loreserverUrl(options.dataPort), token, query: { kind: "id", id: repositoryId } });
    return { kind: "present" };
  } catch (error) {
    if (error instanceof GrpcCallError && error.status === GRPC_NOT_FOUND) {
      return { kind: "absent" };
    }
    return { kind: "unknown", message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Make a project from nothing, or adopt one that already exists.
 *
 * The ordering here is what makes publishing work at all: the row is written
 * before loreserver is asked and removed again if it refuses, so that loreserver
 * announcing the new repository back to Team — while the create call is still
 * open — finds the row already there. A create carrying a repository id asks
 * loreserver for nothing: the repository exists on the author's disk under that
 * id, and what is missing is only the row.
 *
 * **The write and the undo are two commits, and have to be.** Everywhere else
 * that a call writes more than one row it writes them in one transaction — see
 * `inTransaction` in src/identity/database.ts — and this is the one place that
 * cannot. What sits between the two is a request to another server, so a
 * transaction around them would be one held open across an `await`, on the
 * single connection this whole process shares: every unrelated write that
 * happened to land while loreserver was answering would be inside it, and would
 * go with it if it rolled back. Worse, the row is written early *so that another
 * caller can see it* — loreserver announces the repository back over the gRPC
 * service while this call is still open, and a row inside an uncommitted
 * transaction is a row that announcement would not find.
 *
 * So this stays a compensating write, and what it costs is bounded: the window
 * is one refused create, the undo is a delete of a row nothing else has reached
 * yet, and a row left behind by a process that died in the middle is a project
 * on the list with no repository — which `nlteam project forget` takes off, and
 * which denies nobody anything in the meantime.
 *
 * **An adoption by somebody who may not bring a project back asks one thing
 * first**, and is the same two commits: the row, without members, then
 * loreserver, then either the members or the row taken away again. See
 * {@link storeHolds} for what is asked and why the row has nobody in it
 * meanwhile. A process that died in the middle of that leaves a project only
 * the operators can see, which is the safe way round to be wrong.
 */
export async function makeOrAdoptProject(
  options: ProjectCreationSource,
  user: UserRecord,
  request: ProjectCreationRequest,
): Promise<ProjectCreation> {
  // Folded, because hex is hex either way and everything downstream compares
  // this character by character: it becomes the primary key, and the second
  // half of the resource id loreserver asks permission questions about.
  const claimed = request.repositoryId?.toLowerCase();
  if (claimed !== undefined && !isRepositoryId(claimed)) {
    return { kind: "invalid-repository-id" };
  }

  // A create that already happened returns the row it made, before anything else
  // is decided: a client that never saw the answer is retrying, not colliding,
  // and a name or repository "already taken" by its own first attempt would be
  // the wrong thing to tell it.
  if (request.clientId !== undefined) {
    const already = findProjectByClientId(
      options.database,
      user.id,
      projectCreateKey(request.clientId),
    );
    if (already !== undefined) {
      return { kind: "repeat", project: already };
    }
  }

  // A repository id already registered is a collision rather than a silent
  // adoption: the author is publishing what they believe is a new project, and
  // the server already holding it means somebody has, which they have to know
  // before they push into it.
  if (claimed !== undefined && findProjectById(options.database, claimed) !== undefined) {
    return { kind: "repository-taken", repositoryId: claimed };
  }

  // Whether this adoption has a question to ask before anybody is let in.
  const asks = claimed !== undefined && !request.mayBringBack;

  // The row is written before loreserver is asked, and removed again if it
  // refuses. See the note above on why that order matters.
  let project: ProjectRecord;
  try {
    project = createProject(options.database, {
      id: claimed ?? newProjectId(),
      name: request.name,
      description: request.description ?? "",
      createdBy: user.id,
      ...(request.clientId === undefined
        ? {}
        : { clientId: projectCreateKey(request.clientId) }),
      ...(asks ? { members: false } : {}),
    });
  } catch (error) {
    if (error instanceof InvalidProjectNameError) {
      return { kind: "invalid-name", message: error.message };
    }
    return {
      kind: "name-taken",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (claimed !== undefined) {
    if (asks) {
      const held = await storeHolds(options, claimed);
      // The row may have gone while the question was open - an operator
      // forgetting it, most likely - and members seeded onto a project that is
      // not there would be rows about nothing.
      const still = findProjectById(options.database, claimed);
      if (held.kind !== "absent" || still === undefined) {
        // By id alone and not through `forgetProject`, which takes a name as
        // well: this takes away the row written above and nothing else.
        options.database.prepare("DELETE FROM projects WHERE id = ?").run(claimed);
        if (held.kind === "present") {
          return { kind: "repository-held" };
        }
        return {
          kind: "repository-unchecked",
          message: held.kind === "unknown" ? held.message : "the project was removed while it was being recorded",
        };
      }
      // Nobody else has it, so it is the caller's to publish: now they own it,
      // and everybody else is given what project.default_access says.
      seedProjectMembers(options.database, project.id, user.id);
    }
    // Adopted. This repository may have years of history, none of it read yet,
    // and loreserver is the wrong place to ask for one that already exists.
    return { kind: "made", project, adopted: true };
  }

  const config = mintingConfig(options);
  // The repository lifetime and not the sign-in one: this token is handed
  // straight to loreserver for a single create call and then dropped, and a
  // token that outlives its one use by a month is one to be found later.
  const minted = mintToken(user, options.keys.signingKey, config, { purpose: "repository" });
  let repository;
  try {
    repository = await repositoryCreate({
      url: loreserverUrl(options.dataPort),
      token: minted.token,
      id: project.id,
      name: project.name,
      description: project.description,
    });
  } catch (error) {
    forgetProject(options.database, project.id);
    if (error instanceof GrpcCallError && error.status === ALREADY_EXISTS) {
      const held = heldBy(error.statusMessage, project.id);
      return { kind: "name-held", message: error.message, ...(held === undefined ? {} : { repositoryId: held }) };
    }
    return {
      kind: "repository-refused",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  // The branch is loreserver's answer rather than this server's record, which is
  // why it travels with the outcome and not in the row: a caller that has asked
  // for a repository and been told what its first branch is called can say so,
  // and one that adopted has nothing of the kind to say.
  return {
    kind: "made",
    project,
    adopted: false,
    defaultBranch: repository.defaultBranchName,
  };
}
