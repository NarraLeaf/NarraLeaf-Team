/**
 * Reading every project's repository, without anything waiting for it.
 *
 * The database answers instantly and a repository does not: a clone is network
 * work, and the first read of a project Team has never seen is the slowest one
 * it will ever do. So the view is gathered from the database and drawn, and
 * this fills the repository parts in afterwards, telling whoever is drawing
 * that there is something new to draw.
 *
 * Until a project has been read its history and its file are simply absent,
 * which is already what the interface renders as unknown. That is the whole of
 * what a slow or unreachable loreserver costs: freshness. Nothing waits, and
 * nothing on screen turns into an error.
 *
 * One project at a time, on purpose. Two clones at once would compete for the
 * same bandwidth to say the same thing later, and the point of this is that
 * nobody is waiting for any particular one of them.
 */
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { findProjectById } from "./registry.js";
import { openRevisionTree, type RevisionTree } from "./read.js";
import { ensureCheckout, readyMarkerPath } from "./cache.js";
import type { WorkingCopyOptions } from "./workingCopy.js";
import { knowsCommit, knowsCommitsOf, recordCommits } from "../collab/activity.js";
import { emitWebhookEvent } from "../collab/webhooks.js";
import { notifyWatchers } from "../collab/watches.js";
import { isSnapshotMessage, isVersion } from "../authority/versions.js";
import { forLog } from "../identity/audit.js";
import { audienceHosts, authUrl, dataRemoteUrl, type IdentityConfig } from "../identity/config.js";
import { KeyStore } from "../identity/keys.js";
import { identityLayout } from "../identity/layout.js";
import { mintToken } from "../identity/tokens.js";
import { findUserById, isOperator, type UserRecord } from "../identity/users.js";
import { listProjectMembers, mayOpenRepository } from "./members.js";
import { listProjects, PROJECT_PERMISSIONS, resourceIdOf } from "./registry.js";
import {
  readProject,
  readRevisionPage,
  type ProjectReading,
  type RevisionPage,
} from "./read.js";

/** A failure in words, whatever it arrived as. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** How long between passes over every project. */
const DEFAULT_INTERVAL_MS = 60_000;

export interface ProjectReadingsOptions {
  readonly root: string;
  readonly database: DatabaseSync;
  readonly config: IdentityConfig;
  /**
   * Called each time a project's reading changed, naming the project.
   *
   * The id is there because what listens is a session publishing on that
   * project's own topic, and a topic needs to be named.
   */
  readonly onChange?: (projectId: string) => void;
  /**
   * Called when a project stops being readable, or starts again.
   *
   * Only on the change, never on the interval: a repository that has been
   * unreadable for a week is one sentence, not ten thousand. See
   * {@link ProjectReadings.announce}.
   *
   * Optional because only `up` has anywhere to put a line. Everything else
   * reads the same failure off the project itself.
   */
  readonly onReadability?: (line: string) => void;
  readonly intervalMs?: number;
}

/**
 * What one project's repository last said.
 *
 * The map is only ever added to and replaced in whole entries, so a reader
 * taking a view of it never sees half of a project's reading.
 */
/** How many revisions a project's first read puts on the timeline. */
const BACKFILL_REVISIONS = 500;
/** How many new revisions one pass looks at, for a project already on the timeline. */
const NEW_REVISIONS_PER_PASS = 100;

/** How long a request for a revision's files waits for a pass to leave the checkout. */
const REVISION_WAIT_MS = 15_000;

export class ProjectReadings {
  private readonly readings = new Map<string, ProjectReading>();
  /**
   * The projects a read is inside of right now, whichever read it is.
   *
   * One checkout cannot be read twice at once. The pass below replaces a
   * checkout wholesale when it has to clone again, and on Windows a directory
   * the library is holding cannot be removed — so a page being served out of
   * one is a reason for the pass to leave it alone this time round, and a pass
   * already in a project is a reason for the page to say it has not been read.
   * Neither waits for the other: a pass takes as long as a clone takes, and
   * nothing answering a request may sit behind one.
   */
  private readonly inside = new Set<string>();
  /**
   * The projects this server has written a revision to since their checkout was
   * last brought up to date.
   *
   * Asking for a pass is not enough for these. Studio asks for the history
   * milliseconds after a version is saved, and that page and the pass race for
   * the checkout: where the page wins it is read without the version, and the
   * pass leaves the project alone until the next one, a minute later. So
   * whichever of them is first brings the checkout up to date.
   */
  private readonly behind = new Set<string>();
  /**
   * What was last said out loud about each project, so that nothing is said
   * twice. The empty string is "this one reads", which is worth saying once
   * after it has not.
   */
  private readonly announced = new Map<string, string>();
  private keys: KeyStore | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private wanted = false;
  private stopped = false;

  constructor(private readonly options: ProjectReadingsOptions) {}

  /** What Team last read about one project, or undefined if it has not. */
  get(projectId: string): ProjectReading | undefined {
    return this.readings.get(projectId);
  }

  /**
   * Drop what was read about one project, because it is no longer one.
   *
   * For when a project is taken off this server. The reading would otherwise
   * outlive the row it belongs to, and a repository registered again under the
   * same id — which is exactly what an author retrying a publish does — would
   * be answered for out of what was read before it went away.
   *
   * What was said out loud about it goes with it, so that a repository which
   * could not be read, was removed, and came back is reported on again rather
   * than being held to a verdict reached about the last one.
   *
   * The checkout on disk is left alone. It is a cache keyed by repository id,
   * the id is the same repository either way, and throwing a directory away is
   * work that can fail while nothing is waiting on it.
   */
  forget(projectId: string): void {
    this.readings.delete(projectId);
    this.announced.delete(projectId);
    this.behind.delete(projectId);
  }

  /**
   * One page of a project's revision history, read when it is asked for.
   *
   * Never on the interval: this is here rather than in {@link pass} because a
   * history is read by one person looking at one project, and putting it on a
   * loop would make every server pay for every page nobody asked for.
   *
   * Undefined for a project Team has no checkout of. Waits (briefly) for
   * another read of the same checkout, as {@link revisionFiles} does: a page
   * opening a project asks for its files and its history at once, and the
   * history answering "nothing" because the file tree got there first read as
   * an empty project.
   *
   * A version this server saved is in the page from the moment it was saved:
   * see {@link behind}.
   */
  async revisions(
    projectId: string,
    page: { readonly limit: number; readonly limitBytes: number; readonly before?: string },
  ): Promise<RevisionPage | undefined> {
    const deadline = Date.now() + REVISION_WAIT_MS;
    while (this.inside.has(projectId)) {
      if (Date.now() > deadline) {
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.inside.add(projectId);
    try {
      // Both ceilings are the caller's, for the reason the count alone was: how
      // large an answer this server composes is a question about the protocol,
      // and this reader knows about repositories.
      const project = findProjectById(this.options.database, projectId);
      const account =
        project === undefined ? undefined : readerAccount(this.options.database, projectId, project.createdBy);
      // Taken off before the checkout is brought up to date rather than after,
      // so that a version saved meanwhile puts it back on.
      if (this.behind.delete(projectId)) {
        const reach = await this.workingCopyOptions(projectId);
        if (reach !== undefined) {
          // Where it cannot be, the page is what the checkout already held and
          // the next pass tries again.
          await ensureCheckout(reach).catch(() => undefined);
        }
      }
      return await readRevisionPage({
        root: this.options.root,
        projectId,
        ...(account === undefined ? {} : { identity: account.id }),
        limit: page.limit,
        limitBytes: page.limitBytes,
        ...(page.before === undefined ? {} : { before: page.before }),
      });
    } finally {
      this.inside.delete(projectId);
    }
  }

  /**
   * Read files out of one revision, holding the checkout while `use` runs.
   *
   * Waits (briefly) for a pass that is inside this project rather than
   * refusing: a person opening a story should not see "busy" because the
   * minute's refresh happened to be reading the same checkout. Undefined where
   * there is no checkout or no such revision.
   *
   * `clone` is for a caller that cannot settle for "not read yet": restoring a
   * version. A project's first checkout is otherwise made by the next pass, up
   * to a minute after the project's first version was saved (longer on a
   * server with many projects, read one at a time), and a restore asked for in
   * that window would be refused for a version that plainly exists. A page
   * showing files is not given it, because nothing on screen should wait for a
   * clone.
   */
  async revisionFiles<T>(
    projectId: string,
    revision: string,
    use: (tree: RevisionTree) => Promise<T>,
    { clone = false }: { readonly clone?: boolean } = {},
  ): Promise<T | undefined> {
    const project = findProjectById(this.options.database, projectId);
    if (project === undefined) {
      return undefined;
    }
    const deadline = Date.now() + REVISION_WAIT_MS;
    while (this.inside.has(projectId)) {
      if (Date.now() > deadline) {
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.inside.add(projectId);
    let tree: RevisionTree | undefined;
    try {
      const { root, config } = this.options;
      this.keys ??= await KeyStore.open(identityLayout(root).keysDir).catch(() => undefined);
      const reach = {
        root,
        projectId,
        projectName: project.name,
        remote: dataRemoteUrl(audienceHosts(config)[0] ?? "127.0.0.1", config.dataPort),
        ...this.signIn(projectId, project.createdBy),
      };
      if (clone && !existsSync(readyMarkerPath(root, projectId))) {
        // A clone that fails leaves nothing behind (see ensureCheckout), and
        // the open below then answers undefined as it would have anyway.
        await ensureCheckout(reach).catch(() => undefined);
      }
      tree = await openRevisionTree({ ...reach, revision });
      return tree === undefined ? undefined : await use(tree);
    } finally {
      await tree?.close();
      this.inside.delete(projectId);
    }
  }

  /**
   * How the project authority reaches one project's repository to open it and
   * to commit its snapshots, or undefined when there is no such project.
   *
   * Here because this is where minting a repository token already lives: the
   * authority presents the same kind of token the reader does, minted for the
   * same account, and records its snapshots as committed by that account.
   */
  async workingCopyOptions(projectId: string): Promise<WorkingCopyOptions | undefined> {
    const project = findProjectById(this.options.database, projectId);
    if (project === undefined) {
      return undefined;
    }
    const { root, config } = this.options;
    this.keys ??= await KeyStore.open(identityLayout(root).keysDir).catch(() => undefined);
    return {
      root,
      projectId,
      projectName: project.name,
      remote: dataRemoteUrl(audienceHosts(config)[0] ?? "127.0.0.1", config.dataPort),
      ...this.signIn(projectId, project.createdBy),
    };
  }

  /** Begin reading, and keep reading on an interval until stopped. */
  start(): void {
    if (this.stopped) {
      return;
    }
    this.request();
    this.timer = setInterval(() => this.request(), this.options.intervalMs ?? DEFAULT_INTERVAL_MS);
    // Nothing should be kept alive by this: when the screen is gone, so is the
    // reason to read anything.
    this.timer.unref();
  }

  /**
   * Ask for a pass now.
   *
   * A pass already under way is not interrupted and a second one is not
   * started beside it; one more is run after it instead, so that pressing
   * refresh repeatedly costs one extra pass rather than one each.
   *
   * `written` names the project this server has just put a revision into, whose
   * history is then not answered without it, however soon it is asked for.
   */
  request(written?: string): void {
    if (this.stopped) {
      return;
    }
    if (written !== undefined) {
      this.behind.add(written);
    }
    this.wanted = true;
    if (!this.running) {
      void this.drain();
    }
  }

  /** Stop reading. A pass under way is left to finish on its own. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.wanted && !this.stopped) {
        this.wanted = false;
        await this.pass();
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Say — once — that a project's repository could not be read, and why.
   *
   * The rule about *data* is unchanged and is not up for negotiation: a
   * project Team has not read has no history rather than a history of nought,
   * and nothing on any screen turns into an error. This is the other half of
   * that, which was missing: a reader that has never once worked looked
   * exactly like a reader that had not got round to it yet, and a defect that
   * emptied every project on every real deployment survived because of it.
   *
   * Said when the outcome changes and at no other time. A server whose
   * loreserver is down says one sentence, not one a minute for a fortnight,
   * and says one more when it comes back.
   *
   * What counts as read is the count, not the file: a repository nobody has
   * pushed to answers with nought revisions and no file, and that is a
   * complete, correct reading of an empty project rather than a failure.
   *
   * A project nothing has been said about yet is taken to be readable, so a
   * server where everything works says nothing at all. Announcing the first
   * success would put a line about every project on the screen of every
   * healthy server, and a notice printed when nothing is wrong is the fastest
   * way to teach somebody not to read them.
   */
  private announce(project: { id: string; name: string }, reading: ProjectReading): void {
    const report = this.options.onReadability;
    if (report === undefined) {
      return;
    }
    const because = reading.history.revisions === undefined ? (reading.file.reason ?? "") : "";
    if ((this.announced.get(project.id) ?? "") === because) {
      return;
    }
    this.announced.set(project.id, because);
    report(
      because === ""
        ? `read ${project.name}'s repository again`
        : `cannot read ${project.name}'s repository: ${because}`,
    );
  }

  private async pass(): Promise<void> {
    const { root, database, config } = this.options;
    const remote = dataRemoteUrl(audienceHosts(config)[0] ?? "127.0.0.1", config.dataPort);

    // Nothing here settles the environment the version control library reads.
    // Both variables it takes are decided in src/lore/environment.ts, once,
    // before the command that owns this reader starts it — see that file for
    // why deciding them on the first pass was a race this could not win and a
    // failure nobody could see.

    // Once per pass rather than once per project, and re-read each pass so
    // that a key rotated in another terminal is picked up without this being
    // restarted. A Team server that has not been brought up has no keys directory at
    // all, and that is a reason to read without a token rather than to stop.
    this.keys = await KeyStore.open(identityLayout(root).keysDir).catch(() => undefined);

    for (const project of listProjects(database)) {
      if (this.stopped) {
        return;
      }
      if (this.inside.has(project.id)) {
        // Somebody is reading a page out of this checkout. Left as it was and
        // picked up next time round, which costs this project one minute of
        // freshness and costs the request nothing.
        continue;
      }
      this.inside.add(project.id);
      this.behind.delete(project.id);
      try {
        const signIn = this.signIn(project.id, project.createdBy);
        const reading = await readProject({
          root,
          projectId: project.id,
          projectName: project.name,
          remote,
          ...signIn,
        });
        this.readings.set(project.id, reading);
        this.announce(project, reading);
        await this.recordNewCommits(project.id, reading.history.head, signIn.identity);
      } catch (error) {
        // readProject answers rather than raising, so anything reaching here is
        // Team's own doing — minting a token, or something worse. It is put
        // where every other thing Team could not read goes, which is the screen,
        // rather than into a log nobody has open. The pass carries on: one
        // project that cannot be read must not cost the others theirs.
        const reading: ProjectReading = {
          history: {},
          file: {
            readable: false,
            // Escaped for the reason ./content.ts gives: this sentence is
            // printed to whoever is watching, and what an error carries is not
            // always this server's own words.
            reason: `Team could not read this project: ${forLog(describe(error))}`,
          },
          cloned: false,
        };
        this.readings.set(project.id, reading);
        this.announce(project, reading);
      } finally {
        this.inside.delete(project.id);
      }
      this.options.onChange?.(project.id);
    }
  }

  /**
   * Put revisions Team has not recorded yet on the timeline.
   *
   * Only when the head is one it has not seen, so a quiet project costs one
   * query a pass. The first time a project is read its history is backfilled,
   * as far back as {@link BACKFILL_REVISIONS}, so a contribution graph begins
   * with the work already done rather than on the day Team was upgraded.
   * Called inside the pass, which already holds this project's checkout.
   */
  private async recordNewCommits(projectId: string, head: string | undefined, identity: string | undefined): Promise<void> {
    const { database, root } = this.options;
    // A head the project authority wrote is a version, not news: its edits were counted as they
    // were made, and a version saved by hand was recorded when it was saved.
    if (head === undefined || knowsCommit(database, projectId, head) || isVersion(database, projectId, head)) {
      return;
    }
    const known = knowsCommitsOf(database, projectId);
    const limit = known ? NEW_REVISIONS_PER_PASS : BACKFILL_REVISIONS;
    const page = await readRevisionPage({
      root,
      projectId,
      ...(identity === undefined ? {} : { identity }),
      limit,
      limitBytes: 4 * 1024 * 1024,
    }).catch(() => undefined);
    if (page !== undefined) {
      const fresh = known
        ? page.revisions.filter(
            (revision) =>
              !knowsCommit(database, projectId, revision.id) &&
              !isSnapshotMessage(revision.message) &&
              !isVersion(database, projectId, revision.id),
          )
        : [];
      recordCommits(database, projectId, page.revisions);
      // Only what is new since the last pass: the first pass's backfill is history, not news.
      for (const revision of fresh.slice(0, 20).reverse()) {
        notifyWatchers(database, {
          projectId,
          kind: "commit",
          ref: revision.id,
          summary: `${revision.by ?? "?"} 提交了${revision.message ? `：${revision.message.split("\n")[0]!.slice(0, 200)}` : "修改"}`,
        });
        emitWebhookEvent(database, {
          type: "commit",
          projectId,
          ...(revision.by === undefined ? {} : { actor: revision.by }),
          ref: revision.id,
          summary: `${revision.by ?? "?"} committed${revision.message ? `: ${revision.message.split("\n")[0]!.slice(0, 200)}` : ""}`,
        });
      }
    }
  }

  /**
   * Who one project's repository is reached as, and what signs them in.
   *
   * One account for both, so that the session Lore uses is the one this token
   * opened: it holds a session for the owner of every project on the server,
   * and a call that names nobody is given one of them. Nothing where nobody may
   * open the repository — a loreserver that demands nobody's identity accepts
   * the read anyway, and one that does refuses it with a sentence that says so,
   * which is better than Team reading as somebody who has been shut out.
   */
  private signIn(
    projectId: string,
    creatorId: string,
  ): Pick<WorkingCopyOptions, "token" | "authUrl" | "identity"> {
    const account = readerAccount(this.options.database, projectId, creatorId);
    if (account === undefined) {
      return {};
    }
    const token = this.mint(projectId, account);
    return {
      identity: account.id,
      // The https endpoint, and there is no alternative: Lore's client
      // registers handlers for `https` and `ucs-auth` only, and answers a
      // plaintext one with "no authentication implementation registered
      // for scheme 'http'". Trusting it is settled in src/lore/environment.ts.
      ...(token === undefined ? {} : { token, authUrl: authUrl(this.options.config) }),
    };
  }

  /**
   * A token for reading one project, or undefined if none can be made.
   *
   * Named for that project alone, which is the same shape a Studio
   * installation presents.
   */
  private mint(projectId: string, account: UserRecord): string | undefined {
    const keys = this.keys;
    if (keys === undefined) {
      return undefined;
    }
    try {
      return mintToken(account, keys.signingKey, this.options.config, {
        // The reader's own kind, because signing in is what is done with it:
        // the version-control library presents it to this server's own sign-in
        // exchange (src/lore/environment.ts) and keeps the session it is given
        // back. A repository token is refused there, and would leave every
        // read of every project failing as "not authorized". A plain sign-in
        // token would be the project owner's, good for a session as them, in a
        // file on this machine's disk; this one is good for reading and no
        // more (`TokenUse` in src/identity/tokens.ts).
        purpose: "reader",
        resources: [{ resource_id: resourceIdOf(projectId), permission: [...PROJECT_PERMISSIONS] }],
      }).token;
    } catch {
      return undefined;
    }
  }
}

/**
 * The account Team reads a project as.
 *
 * The creator while they may still open the repository; otherwise any owner or
 * editor who is not disabled; otherwise an operator. Reading as somebody the
 * repository would refuse is a read that fails for a reason nobody can see,
 * and a project whose creator was moved to reviewer is still a project Team
 * has to read.
 */
function readerAccount(database: DatabaseSync, projectId: string, creatorId: string): UserRecord | undefined {
  const usable = (user: UserRecord | undefined): user is UserRecord =>
    user !== undefined && user.disabledAt === undefined && mayOpenRepository(database, projectId, user);
  const creator = findUserById(database, creatorId);
  if (usable(creator)) {
    return creator;
  }
  for (const member of listProjectMembers(database, projectId)) {
    const user = findUserById(database, member.userId);
    if (usable(user)) {
      return user;
    }
  }
  for (const row of database.prepare("SELECT user_id FROM user_groups WHERE group_name = 'admin'").all()) {
    const user = findUserById(database, String((row as { user_id: unknown }).user_id));
    if (usable(user) && isOperator(user.groups)) {
      return user;
    }
  }
  return undefined;
}
