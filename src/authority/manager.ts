/**
 * The project authorities a running server holds: one per team project that somebody has open,
 * loaded on first use and let go when it goes quiet.
 *
 * This is what makes Team the place a team project's current state lives. Every Studio sends its
 * edits here (`doc.intent`); the authority applies them with Studio's own kernel, writes each to the
 * log before it counts, and publishes it on the project's `doc` topic for every Studio to apply.
 * Nobody's machine is in charge, and when everybody closes the project nothing ends: the state is
 * the last snapshot plus the log, and the next person to open it gets exactly that.
 *
 * History versions are snapshots: the authority's documents committed to the project's repository
 * as an ordinary revision - on a timer once the project has gone quiet, and on request when somebody
 * saves a version by hand. A restore puts an older revision's documents back as the current state,
 * and is itself a step in the log and a new version, so it can be undone too.
 *
 * An asset's file travels apart from its record: the operation names transfers, which the server
 * collects through its blob store (`collectBytes`) and writes into the snapshot beside the records.
 */
import type { DatabaseSync } from "node:sqlite";

import {
  ASSET_CONTENT_ROOT,
  assetBytesOf,
  fileBytesOf,
  isTeamFilePath,
  type KernelDocument,
  type KernelOp,
} from "../../studio-kernel/vendor/kernel.js";
import { reachesRepositoryState } from "./filePath.js";
import { removePrototypeAccessor, unfitForKernel } from "./opShape.js";
import type { LoadedProject } from "./projectFiles.js";
import { ProjectAuthority, type HeldFileNote, type ProjectEffect, type ProjectRefusalReason } from "./projectAuthority.js";
import {
  appendEffect,
  effectsAfter,
  lastSeq,
  markSnapshot,
  pruneEffects,
  prunedThrough,
  snapshotMark,
  type SnapshotMark,
  type StoredEffect,
} from "./store.js";
import { newestVersionAmong, recordVersion } from "./versions.js";
import { RepositoryNotEmptyError } from "../projects/workingCopy.js";

export type { LoadedProject } from "./projectFiles.js";

/** A file a snapshot writes from bytes that came through the blob store. */
export interface SnapshotBlob {
  readonly path: string;
  readonly bytes: Buffer;
  /** Written over a different file at the path - a whole file - where an asset's content never is. */
  readonly replace?: boolean;
}

/**
 * Somewhere bytes owed to the next saved version are kept once they have arrived, so a restart
 * before that version does not lose them: the blob store itself is emptied whenever the server
 * starts. Dropped once a version holds them and has had time to reach the disk.
 */
export interface OwedBytesKeeper {
  save(projectId: string, transferId: string, bytes: Buffer): Promise<void>;
  load(projectId: string, transferId: string): Promise<Buffer | undefined>;
  drop(projectId: string, transferId: string): Promise<void>;
}

export interface ProjectAuthoritiesOptions {
  readonly database: DatabaseSync;
  /** The project's documents at the latest revision, or undefined when there is no such project. */
  readonly open: (projectId: string) => Promise<LoadedProject | undefined>;
  /** The project's documents at one revision, for a restore. */
  readonly openAt: (projectId: string, revision: string) => Promise<LoadedProject | undefined>;
  /** Commit files as one revision; answers the revision, absent when nothing changed. */
  readonly commit: (
    projectId: string,
    files: ReadonlyMap<string, string | Buffer>,
    message: string,
    blobs: readonly SnapshotBlob[],
    /** Files held only as a note, which the version keeps as they are rather than removes. */
    keep: ReadonlySet<string>,
  ) => Promise<{ readonly revision?: string }>;
  /**
   * The bytes of one transfer an asset operation named, once it has arrived, or undefined while it
   * has not. Absent on a server with nowhere for files to land: asset files then stay where the
   * author's Studio holds them until it publishes them some other way.
   */
  readonly collectBytes?: (projectId: string, transferId: string) => Promise<Buffer | undefined>;
  /** Where arrived bytes wait for the next saved version. Without one they wait in the blob store. */
  readonly keepBytes?: OwedBytesKeeper;
  /**
   * Put a project's first version into its repository from files written straight into the working
   * copy (see `seedWorkingCopy`). Absent on a server that cannot; {@link ProjectAuthorities.seed}
   * then refuses.
   */
  readonly seed?: (
    projectId: string,
    write: (place: (relativePath: string) => string) => Promise<readonly string[]>,
    message: string,
  ) => Promise<{ readonly revision?: string; readonly changed: readonly string[] }>;
  /** Tell every Studio on the project what happened. */
  readonly publish: (projectId: string, event: DocTopicEvent) => void;
  readonly log?: (line: string) => void;
  readonly clock?: () => number;
  readonly idleSnapshotMs?: number;
  readonly maxSnapshotMs?: number;
  readonly unloadMs?: number;
  /**
   * How long an applied edit is kept in the log once a saved version holds it. Beyond this a
   * Studio that has been away starts again from the last saved version, and an offline edit based
   * on something older is refused - its collisions can no longer be checked. Default thirty days.
   */
  readonly retainMs?: number | (() => number | undefined);
}

/** What a Studio asked for. `document`, `op` and `derived` are Studio's. */
export interface DocIntent {
  readonly clientId: string;
  readonly accountId: string;
  readonly by: string;
  readonly document: KernelDocument;
  readonly op: KernelOp;
  readonly derived?: unknown;
  readonly basedOn?: number;
}

/** One applied edit, as it travels. */
export interface DocEffect {
  readonly seq: number;
  readonly clientId: string;
  readonly accountId: string | null;
  readonly by: string;
  readonly document: unknown;
  readonly op: unknown;
  readonly derived?: unknown;
  readonly at: string;
}

export type DocRefusalReason = ProjectRefusalReason;

export type DocAnswer =
  | { readonly kind: "effect"; readonly effect: DocEffect }
  | {
      readonly kind: "refusal";
      readonly clientId: string;
      readonly reason: DocRefusalReason;
      readonly detail?: string;
      readonly conflicts?: readonly string[];
    };

/** What a project's `doc` topic carries. */
export type DocTopicEvent =
  | { readonly kind: "doc-effect"; readonly effect: DocEffect }
  | { readonly kind: "doc-snapshot"; readonly seq: number; readonly revision: string; readonly label?: string }
  | { readonly kind: "doc-reset"; readonly seq: number; readonly revision: string; readonly by: string };

export interface DocHead {
  readonly seq: number;
  readonly snapshot?: SnapshotMark;
  /** The log is cleared up to here: a Studio behind it starts from the last saved version. */
  readonly prunedThrough: number;
}

/** The files of the last saved version, as a Studio starting from it reads them. */
export interface DocBase {
  readonly seq: number;
  readonly revision: string | null;
  readonly files: ReadonlyMap<string, string | Buffer>;
  /**
   * Files the version has that are not held here: too large (read them from the revision), or with
   * their bytes still on their way (collect the transfer).
   */
  readonly notes: ReadonlyMap<string, HeldFileNote>;
}

const RESTORE_OP = "restore-revision";

/**
 * What the client id of a restore begins with.
 *
 * A restore is written to the log by this server, under an id it makes from the project and the
 * seq the restore will have. The log holds a client id once for a project, so the ids that begin
 * like this are this server's to mint and nobody else's: an edit sent under one is refused, or
 * whoever sent it would have decided which restore fails on the constraint.
 */
const RESTORE_CLIENT_PREFIX = "restore:";

const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEGACY_ID = /^[0-9a-f]{64}$/i;

/**
 * Where an asset's bytes live in a project: `assets/content/<2>/<2>/<rest>` of the asset's id with
 * its hyphens dropped - the same split Studio's `splitAssetStorageId` makes, because that is where
 * every Studio reads the file from. A bundle's files sit under that directory by their own path.
 *
 * ❗ **The id, never the digest.** A part's `path` is null for "the asset's own file", and an
 * earlier reading of that as "file it by its content" put every imported asset where no Studio looks,
 * so a fresh clone showed them all as unreadable.
 *
 * Undefined for an id that is neither a UUID nor a legacy 64-hex digest, or a bundle path that is
 * absolute or climbs out of the asset: both arrive from a client, and a path decides where bytes land.
 */
export function assetContentPath(assetId: string, inBundle: string | null = null): string | undefined {
  if (!UUID_ID.test(assetId) && !LEGACY_ID.test(assetId)) return undefined;
  const hex = assetId.replaceAll("-", "");
  const root = `assets/content/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex.slice(4)}`;
  if (inBundle === null) return root;
  const segments = inBundle.split(/[\\/]/);
  if (inBundle.length === 0 || inBundle.startsWith("/") || segments.some((part) => part === "" || part === "." || part === "..")) {
    return undefined;
  }
  return `${root}/${segments.join("/")}`;
}

/**
 * How long bytes a version took in are still kept beside it. The version-control server has written
 * the version to disk well before this; see `FLUSH_DELAY_SECONDS` in ../loreserver/layout.ts.
 */
const SETTLED_AFTER_MS = 60_000;

interface Loaded {
  authority: ProjectAuthority;
  base: DocBase;
  snapshotSeq: number;
  lastEdit: number;
  lastSnapshot: number;
  lastTouch: number;
  unreadable: LoadedProject["unreadable"];
  /** File transfers named since the last snapshot, still to be written into one. */
  owedBytes: Map<string, OwedTransfer>;
  /** Kept bytes a version holds since `at`, let go of once that version is surely on disk. */
  settledBytes: Array<{ readonly transferId: string; readonly at: number }>;
  calling?: { accountId: string };
}

interface OwedTransfer {
  transferId: string;
  path: string;
  /** A whole file, written over what was there; an asset's content is not. */
  replace: boolean;
  /**
   * Named by an edit to the asset whose file this is, rather than by a whole file put at the path.
   * The authority holds nothing for such a file; see {@link ProjectAuthorities.#owe}.
   */
  ofAsset: boolean;
  /** Kept by the {@link OwedBytesKeeper}: safe across a restart. */
  kept: boolean;
}

/**
 * Every transfer an operation names, with where its bytes go. `dropped` is told, in a few words,
 * of a transfer that is named and will not be written.
 *
 * ❗ **A whole file's bytes go to the path the edit addressed, and to nowhere the transfer says.**
 * The kernel hands the transfer back as `{ path: document.path, ...blob }`, so a `path` written
 * into the transfer itself comes out on top of the file's own. Read from there, the edit was held
 * to every rule for the file it addressed - its area, its name, who holds it - while its bytes
 * were written wherever the sender liked inside the working copy, the repository's own folder
 * included. So the path is taken from the document and the transfer is asked only for its id.
 *
 * And the path is asked about again here, whatever was asked when the edit arrived: this is also
 * read out of the log, which may hold an edit from a build that asked less, and an edit the
 * kernel refuses on replay is still passed through here for its transfers.
 */
function owedBy(document: KernelDocument, op: KernelOp, dropped: (why: string) => void): OwedTransfer[] {
  const owed: OwedTransfer[] = assetBytesOf(op).flatMap((part) => {
    const path = typeof part.transferId === "string" && typeof part.assetId === "string" && (part.path === null || typeof part.path === "string")
      ? assetContentPath(part.assetId, part.path)
      : undefined;
    return path === undefined ? [] : [{ transferId: part.transferId, path, replace: false, ofAsset: true, kept: false }];
  });
  const file = fileBytesOf(document, op);
  if (file !== undefined) {
    const path = (document as { path?: unknown }).path;
    if (typeof file.transferId !== "string" || typeof path !== "string" || !sharedAsFile(path)) {
      dropped("the file it addresses is not one a team project shares");
    } else {
      owed.push({ transferId: file.transferId, path, replace: !path.startsWith(`${ASSET_CONTENT_ROOT}/`), ofAsset: false, kept: false });
    }
  }
  return owed;
}

/**
 * The path an edit puts a whole file at - with its bytes inside it, as a transfer, or to remove
 * it - or undefined for any other edit.
 */
function wholeFileOf(document: KernelDocument, op: KernelOp): string | undefined {
  // Read out of the log as well as off an edit that has just landed, so nothing is taken for granted
  // about the shape of either.
  if (typeof document !== "object" || document === null || typeof op !== "object" || op === null) {
    return undefined;
  }
  const { doc, path } = document as { doc?: unknown; path?: unknown };
  return doc === "file" && typeof path === "string" && (op as { op?: unknown }).op === "put-file" ? path : undefined;
}

/** Whether bytes may be written at a path: the kernel shares it as a file, and it is not the repository's own. */
function sharedAsFile(path: string): boolean {
  try {
    return isTeamFilePath(path) && !reachesRepositoryState(path);
  } catch {
    // The kernel throws at a path it cannot read as one at all (an empty part, a drive letter).
    return false;
  }
}

export class ProjectAuthorities {
  readonly #options: ProjectAuthoritiesOptions;
  readonly #loaded = new Map<string, Loaded>();
  readonly #loading = new Map<string, Promise<Loaded | undefined>>();
  readonly #snapshotting = new Map<string, Promise<unknown>>();
  /** Projects taking their first version from a package right now. */
  readonly #seeding = new Set<string>();
  #timer: NodeJS.Timeout | undefined;

  constructor(options: ProjectAuthoritiesOptions) {
    this.#options = options;
    // Here because this is made once, as the server comes up, before any edit can arrive: from
    // then on an id that names the prototype names nothing. See ./opShape.ts.
    removePrototypeAccessor();
  }

  #retainMs(): number {
    const value = typeof this.#options.retainMs === "function" ? this.#options.retainMs() : this.#options.retainMs;
    return value ?? 30 * 24 * 60 * 60_000;
  }

  #now(): number {
    return this.#options.clock?.() ?? Date.now();
  }

  start(everyMs = 15_000): void {
    this.#timer ??= setInterval(() => {
      // Nothing awaits a pass, so whatever one rejects with is caught here or nowhere: and
      // nowhere, in a process with no handler for an unhandled rejection, is the server going
      // down - again on the next pass, for as long as the cause lasts.
      this.tick().catch((error: unknown) => {
        this.#options.log?.(`authority: a pass over the loaded projects failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, everyMs);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    await Promise.all(
      [...this.#loaded.entries()]
        .filter(([, loaded]) => loaded.authority.seq > loaded.snapshotSeq)
        .map(([projectId]) => this.snapshot(projectId).catch(() => undefined)),
    );
  }

  head(projectId: string): DocHead {
    const mark = snapshotMark(this.#options.database, projectId);
    const seq = Math.max(lastSeq(this.#options.database, projectId), mark?.seq ?? 0);
    return { seq, ...(mark === undefined ? {} : { snapshot: mark }), prunedThrough: prunedThrough(this.#options.database, projectId) };
  }

  async base(projectId: string): Promise<DocBase | undefined> {
    return (await this.#ensure(projectId))?.base;
  }

  /** One file as the project holds it now, and the seq that is. Undefined for no such project. */
  async current(
    projectId: string,
    path: string,
  ): Promise<{ seq: number; revision: string | null; content: ReturnType<ProjectAuthority["contentOf"]> } | undefined> {
    const loaded = await this.#ensure(projectId);
    if (loaded === undefined) return undefined;
    loaded.lastTouch = this.#now();
    // A file held only as a note is as the last saved version has it: that revision is where to read it.
    return { seq: loaded.authority.seq, revision: loaded.base.revision, content: loaded.authority.contentOf(path) };
  }

  /** How every project held in memory stands, for an operator. */
  status(): Array<{
    projectId: string;
    seq: number;
    snapshotSeq: number;
    lastSnapshotAt: number;
    lastEditAt: number;
    owedFiles: number;
    unreadable: number;
    documents: number;
  }> {
    return [...this.#loaded.entries()].map(([projectId, loaded]) => ({
      projectId,
      seq: loaded.authority.seq,
      snapshotSeq: loaded.snapshotSeq,
      lastSnapshotAt: loaded.lastSnapshot,
      lastEditAt: loaded.lastEdit,
      owedFiles: loaded.owedBytes.size,
      unreadable: loaded.unreadable.length,
      documents: loaded.authority.paths().length,
    }));
  }

  /**
   * Every file the project holds now that the authority keeps, with its size: documents and whole
   * files, and the ones held only as a note of their digest. Undefined for no such project.
   */
  async currentFiles(projectId: string): Promise<{ seq: number; revision: string | null; files: Array<{ path: string; size: number; note: boolean }> } | undefined> {
    const loaded = await this.#ensure(projectId);
    if (loaded === undefined) return undefined;
    loaded.lastTouch = this.#now();
    const files: Array<{ path: string; size: number; note: boolean }> = [];
    for (const path of loaded.authority.paths()) {
      const content = loaded.authority.contentOf(path);
      if (content === undefined) continue;
      files.push("bytes" in content ? { path, size: content.bytes.length, note: false } : { path, size: content.note.size, note: true });
    }
    return { seq: loaded.authority.seq, revision: loaded.base.revision, files };
  }

  /**
   * Every path of the project that is taken, as far as this server knows: the files the authority
   * holds, and the folder each asset's bytes are kept in, which the authority does not hold but a
   * version does. What a new file's path is compared with before it is allowed. Undefined for no
   * such project.
   */
  async takenPaths(projectId: string): Promise<readonly string[] | undefined> {
    const loaded = await this.#ensure(projectId);
    if (loaded === undefined) return undefined;
    const taken = [...loaded.authority.paths()];
    for (const id of loaded.authority.assetIds()) {
      const content = assetContentPath(id);
      if (content !== undefined) taken.push(content);
    }
    return taken;
  }

  /** Documents the authority could not read when it loaded the project. */
  unreadable(projectId: string): LoadedProject["unreadable"] {
    const loaded = this.#loaded.get(projectId);
    if (loaded === undefined) return [];
    const still = loaded.authority.unreadable();
    return loaded.unreadable.filter((entry) => still.has(entry.path));
  }

  effects(
    projectId: string,
    after: number,
    page: { readonly limit: number; readonly limitBytes: number },
  ): { effects: DocEffect[]; more: boolean } {
    const read = effectsAfter(this.#options.database, projectId, after, page);
    return { effects: read.effects.map(toDocEffect), more: read.more };
  }

  async load(projectId: string): Promise<boolean> {
    return (await this.#ensure(projectId)) !== undefined;
  }

  async intent(projectId: string, intent: DocIntent): Promise<DocAnswer> {
    if (intent.clientId.startsWith(RESTORE_CLIENT_PREFIX)) {
      return {
        kind: "refusal",
        clientId: intent.clientId,
        reason: "rejected",
        detail: "a client id may not begin with restore:, which this server keeps for the restores it records",
      };
    }
    // A resend of something already applied - perhaps before a restart - gets the first effect.
    // The same account's resend, and nobody else's: a client id is minted by a Studio, so one
    // account can send an edit under the id another is about to use, and an answer found by the
    // id alone told that other account its edit had landed when it was never applied.
    const earlier = this.#options.database
      .prepare("SELECT seq, account_id FROM doc_effects WHERE project_id = ? AND client_id = ?")
      .get(projectId, intent.clientId) as { seq: number; account_id: string | null } | undefined;
    if (earlier !== undefined && earlier.account_id === intent.accountId) {
      const found = effectsAfter(this.#options.database, projectId, earlier.seq - 1, { limit: 1 }).effects[0];
      if (found !== undefined) {
        return { kind: "effect", effect: toDocEffect(found) };
      }
    }
    if (earlier !== undefined) {
      // The id is in the log under another account (or one since deleted). The log holds a
      // client id once for a project, so this edit cannot be written under it: refused, which
      // its author sees, rather than answered with an edit that is not theirs. Under an id of
      // its own it lands.
      this.#options.log?.(
        `authority: ${projectId} refused an edit from ${intent.accountId}: its client id is in the log under another account`,
      );
      return {
        kind: "refusal",
        clientId: intent.clientId,
        reason: "rejected",
        detail: "that client id is already used by another edit in this project; send the edit under a new one",
      };
    }

    const loaded = await this.#ensure(projectId);
    if (loaded === undefined) {
      return { kind: "refusal", clientId: intent.clientId, reason: "rejected", detail: "no such project" };
    }
    if (intent.basedOn !== undefined && intent.basedOn < prunedThrough(this.#options.database, projectId)) {
      // Written against a state the log no longer reaches back to: nothing can say what it collides
      // with, so it is handed back to its author rather than allowed to land over anybody.
      return {
        kind: "refusal",
        clientId: intent.clientId,
        reason: "conflict",
        detail: "this edit was made against a version too old to check",
        conflicts: ["*"],
      };
    }
    loaded.lastTouch = this.#now();
    loaded.calling = { accountId: intent.accountId };
    let answer;
    try {
      answer = loaded.authority.submit({
        clientId: intent.clientId,
        accountId: intent.accountId,
        by: intent.by,
        document: intent.document,
        op: intent.op,
        ...(intent.derived === undefined ? {} : { derived: intent.derived }),
        ...(intent.basedOn === undefined ? {} : { basedOn: intent.basedOn }),
      });
    } finally {
      delete loaded.calling;
    }
    if (answer.kind === "refusal") {
      return {
        kind: "refusal",
        clientId: answer.clientId,
        reason: answer.reason,
        ...(answer.detail === undefined ? {} : { detail: answer.detail }),
        ...(answer.conflicts === undefined ? {} : { conflicts: answer.conflicts }),
      };
    }
    loaded.lastEdit = this.#now();
    for (const owed of this.#owe(projectId, loaded, answer.seq, intent.document, intent.op, this.#now())) {
      // Perhaps already here: a file is sent before the edit that names it.
      void this.bytesArrived(projectId, owed.transferId);
    }
    const effect: DocEffect = {
      seq: answer.seq,
      clientId: answer.clientId,
      accountId: intent.accountId,
      by: answer.by,
      document: answer.document,
      op: answer.op,
      ...(answer.derived === undefined ? {} : { derived: answer.derived }),
      at: answer.at,
    };
    this.#options.publish(projectId, { kind: "doc-effect", effect });
    return { kind: "effect", effect };
  }

  /**
   * A transfer has finished arriving. When a loaded project owes it to its next version, keep it
   * somewhere that survives a restart. Safe to call for any transfer, and more than once.
   */
  async bytesArrived(projectId: string, transferId: string): Promise<void> {
    const keeper = this.#options.keepBytes;
    const owed = this.#loaded.get(projectId)?.owedBytes.get(transferId);
    if (keeper === undefined || this.#options.collectBytes === undefined || owed === undefined || owed.kept) {
      return;
    }
    try {
      const bytes = await this.#options.collectBytes(projectId, transferId);
      if (bytes !== undefined) {
        await keeper.save(projectId, transferId, bytes);
        owed.kept = true;
      }
    } catch (error) {
      this.#options.log?.(`authority: ${projectId} could not keep transfer ${transferId}: ${String(error)}`);
    }
  }

  /** The bytes of an owed transfer: kept, or still in the blob store, or not here yet. */
  async #owedBytes(projectId: string, owed: OwedTransfer): Promise<Buffer | undefined> {
    const kept = await this.#options.keepBytes?.load(projectId, owed.transferId).catch(() => undefined);
    if (kept !== undefined) {
      owed.kept = true;
      return kept;
    }
    return this.#options.collectBytes?.(projectId, owed.transferId);
  }

  /**
   * Save what the project holds now as a history version. `savedBy` is the account that asked, for
   * a version saved by hand; one the server saves on its own names nobody and is marked automatic.
   */
  async snapshot(projectId: string, label?: string, savedBy?: string): Promise<{ revision?: string; seq: number }> {
    const previous = this.#snapshotting.get(projectId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.#snapshotOnce(projectId, label, savedBy));
    this.#snapshotting.set(projectId, run);
    try {
      return await run;
    } finally {
      if (this.#snapshotting.get(projectId) === run) {
        this.#snapshotting.delete(projectId);
      }
    }
  }

  async #snapshotOnce(projectId: string, label?: string, savedBy?: string): Promise<{ revision?: string; seq: number }> {
    const loaded = await this.#ensure(projectId);
    if (loaded === undefined) {
      throw new Error("no such project");
    }
    const seq = loaded.authority.seq;
    const trimmed = label?.trim();
    const message = trimmed === undefined || trimmed === ""
      ? `Team snapshot at seq ${seq}`
      : `${trimmed}\n\nTeam snapshot at seq ${seq}`;
    const files = loaded.authority.serialize();

    // Files that have arrived go in with their records; one still on its way waits for the next
    // snapshot, which is what keeps a version from naming a file it does not hold for long.
    const blobs: SnapshotBlob[] = [];
    const written: Array<{ owed: OwedTransfer; bytes: Buffer }> = [];
    for (const owed of loaded.owedBytes.values()) {
      const bytes = await this.#owedBytes(projectId, owed);
      if (bytes !== undefined) {
        blobs.push({ path: owed.path, bytes, ...(owed.replace ? { replace: true } : {}) });
        written.push({ owed, bytes });
      }
    }

    const notes = loaded.authority.notes();
    // What this server cannot read stays in the version as it is. It is in none of the files above,
    // and a version without it would delete it: a story a newer Studio saved went that way.
    const keep = new Set([...notes.keys(), ...loaded.authority.unreadable()]);
    const committed = await this.#options.commit(projectId, files, message, blobs, keep);
    for (const { owed, bytes } of written) {
      loaded.owedBytes.delete(owed.transferId);
      loaded.authority.settle(owed.path, owed.transferId, bytes);
      loaded.settledBytes.push({ transferId: owed.transferId, at: this.#now() });
    }
    const now = this.#now();
    if (committed.revision !== undefined) {
      recordVersion(this.#options.database, {
        projectId,
        revision: committed.revision,
        seq,
        fromSeq: loaded.snapshotSeq,
        ...(trimmed === undefined || trimmed === "" ? {} : { label: trimmed }),
        ...(savedBy === undefined ? {} : { savedBy }),
        auto: savedBy === undefined,
        at: now,
      });
    }
    const revision = committed.revision ?? snapshotMark(this.#options.database, projectId)?.revision ?? null;
    markSnapshot(this.#options.database, projectId, { seq, revision, at: now });
    loaded.base = { seq, revision, files: loaded.authority.serialize(), notes: loaded.authority.notes() };
    loaded.snapshotSeq = seq;
    loaded.lastSnapshot = now;
    if (committed.revision !== undefined) {
      this.#options.publish(projectId, {
        kind: "doc-snapshot",
        seq,
        revision: committed.revision,
        ...(trimmed === undefined || trimmed === "" ? {} : { label: trimmed }),
      });
      this.#options.log?.(`authority: ${projectId} saved a version at seq ${seq} (${committed.revision.slice(0, 12)})`);
    }
    return { ...(committed.revision === undefined ? {} : { revision: committed.revision }), seq };
  }

  /**
   * Give a project that holds nothing yet its first version, from files written into its working
   * copy - a project made from an uploaded package.
   *
   * Refused for a project with any state at all: an edit in the log, a saved version, or a loaded
   * authority that has applied one. The repository is asked as well, by the working copy, because a
   * Studio may have pushed to it without passing through here. What the authority held for the empty
   * project is dropped afterwards, so the next use reads the new version rather than writing an empty
   * project back over it.
   */
  async seed(
    projectId: string,
    write: (place: (relativePath: string) => string) => Promise<readonly string[]>,
    message: string,
    by: string,
  ): Promise<{ revision?: string; changed: readonly string[] }> {
    const seed = this.#options.seed;
    if (seed === undefined) {
      throw new Error("this server cannot put a first version into a project");
    }
    const database = this.#options.database;
    const loaded = this.#loaded.get(projectId);
    if (
      this.#seeding.has(projectId)
      || lastSeq(database, projectId) > 0
      || snapshotMark(database, projectId) !== undefined
      || (loaded !== undefined && loaded.authority.seq > 0)
    ) {
      throw new RepositoryNotEmptyError();
    }
    this.#seeding.add(projectId);
    try {
      const result = await seed(projectId, write, message);
      this.#loaded.delete(projectId);
      if (result.revision !== undefined) {
        // A Studio that had the empty project open starts again from the version that now exists.
        this.#options.publish(projectId, { kind: "doc-reset", seq: 0, revision: result.revision, by });
      }
      return result;
    } finally {
      this.#seeding.delete(projectId);
    }
  }

  async restore(projectId: string, revision: string, who: { accountId: string; by: string }): Promise<{ seq: number; revision: string }> {
    const documents = await this.#options.openAt(projectId, revision);
    if (documents === undefined) {
      throw new Error("that revision could not be read");
    }
    const loaded = await this.#ensure(projectId);
    if (loaded === undefined) {
      throw new Error("no such project");
    }
    const seq = loaded.authority.seq + 1;
    appendEffect(this.#options.database, projectId, {
      seq,
      clientId: `${RESTORE_CLIENT_PREFIX}${projectId}:${seq}`,
      accountId: who.accountId,
      by: who.by,
      document: { doc: "project" },
      op: { op: RESTORE_OP, revision },
      at: this.#now(),
    });
    loaded.unreadable = documents.unreadable;
    loaded.authority = this.#authorityFrom(projectId, loaded, documents.files, seq);
    loaded.authority.raiseFloor(seq);
    loaded.lastEdit = this.#now();
    const saved = await this.snapshot(projectId, `Restored ${revision.slice(0, 12)}`, who.accountId);
    const head = saved.revision ?? snapshotMark(this.#options.database, projectId)?.revision ?? revision;
    this.#options.publish(projectId, { kind: "doc-reset", seq, revision: head, by: who.by });
    return { seq, revision: head };
  }

  /**
   * Let go of a project whose repository was deleted for good.
   *
   * Whatever was held for it is dropped unsaved: there is no repository left to
   * save a version into, and a project kept loaded would go on trying to.
   */
  forget(projectId: string): void {
    this.#loaded.delete(projectId);
  }

  async tick(): Promise<void> {
    const now = this.#now();
    const idle = this.#options.idleSnapshotMs ?? 60_000;
    const max = this.#options.maxSnapshotMs ?? 10 * 60_000;
    const unload = this.#options.unloadMs ?? 30 * 60_000;
    for (const [projectId, loaded] of [...this.#loaded.entries()]) {
      for (const owed of loaded.owedBytes.values()) {
        if (!owed.kept) await this.bytesArrived(projectId, owed.transferId);
      }
      await this.#dropSettled(projectId, loaded, now - SETTLED_AFTER_MS);
      const unsaved = loaded.authority.seq > loaded.snapshotSeq || loaded.owedBytes.size > 0;
      if (unsaved && (now - loaded.lastEdit >= idle || now - loaded.lastSnapshot >= max)) {
        await this.snapshot(projectId).catch((error: unknown) => {
          this.#options.log?.(`authority: ${projectId} could not save a version: ${String(error)}`);
        });
        continue;
      }
      try {
        pruneEffects(this.#options.database, projectId, loaded.snapshotSeq, now - this.#retainMs());
      } catch (error) {
        // Tidying is two writes and a read of the database, and any of them can fail. One
        // project's log not being tidied this time is not a reason to leave the projects after
        // it unsaved: it is tried again on the next pass, and said each time it fails.
        this.#options.log?.(
          `authority: ${projectId} could not have its log (doc_effects) tidied: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (!unsaved && now - loaded.lastTouch >= unload && !this.#snapshotting.has(projectId)) {
        this.#loaded.delete(projectId);
      }
    }
  }

  /** Let go of kept bytes whose version was saved by `before`. */
  async #dropSettled(projectId: string, loaded: Loaded, before: number): Promise<void> {
    const due = loaded.settledBytes.filter((one) => one.at <= before);
    if (due.length === 0) return;
    loaded.settledBytes = loaded.settledBytes.filter((one) => one.at > before);
    for (const { transferId } of due) {
      // Named again since, by an edit no version holds yet: it is owed, not settled.
      if (loaded.owedBytes.has(transferId)) continue;
      await this.#options.keepBytes?.drop(projectId, transferId).catch(() => undefined);
    }
  }

  /**
   * Where a project really stands, when the version written down as its latest is not in its
   * repository.
   *
   * The version-control server answers a push before the push is on its disk, so one that ends right
   * then comes back holding an older version than the one this database remembers. The edits between
   * the two are still in the log. Going back to the newest version that does exist is what has them
   * applied again and saved again, rather than counted as saved and lost.
   */
  #stands(projectId: string, documents: LoadedProject, mark: SnapshotMark | undefined): SnapshotMark | undefined {
    const history = documents.history;
    if (mark === undefined || mark.revision === null || history === undefined) {
      return mark;
    }
    const database = this.#options.database;
    if (history[0] === mark.revision) {
      // A save that found nothing to write moves the mark on past the version it stands beside. Up to
      // 1.1.2 that was also what followed a save cut off halfway, whose edits were then in no
      // version. Applying what came after the version again is right for both: it comes to nothing
      // for the first, and brings the second back.
      const written = newestVersionAmong(database, projectId, [mark.revision])?.seq ?? 0;
      return written < mark.seq && prunedThrough(database, projectId) <= written ? { ...mark, seq: written } : mark;
    }
    if (history.includes(mark.revision)) {
      return mark;
    }
    const newest = newestVersionAmong(database, projectId, history);
    const back: SnapshotMark = { seq: newest?.seq ?? 0, revision: history[0] ?? null, at: newest?.at ?? mark.at };
    const pruned = prunedThrough(database, projectId);
    this.#options.log?.(
      `authority: ${projectId} the version at seq ${mark.seq} (${mark.revision.slice(0, 12)}) is not in the repository; `
      + `applying the logged edits after seq ${back.seq} again`
      + (pruned > back.seq ? `, except those up to seq ${pruned}, which the log no longer holds` : ""),
    );
    markSnapshot(database, projectId, back);
    return back;
  }

  async #ensure(projectId: string): Promise<Loaded | undefined> {
    const loaded = this.#loaded.get(projectId);
    if (loaded !== undefined) return loaded;
    const pending = this.#loading.get(projectId);
    if (pending !== undefined) return pending;
    const loading = this.#load(projectId);
    this.#loading.set(projectId, loading);
    try {
      return await loading;
    } finally {
      this.#loading.delete(projectId);
    }
  }

  async #load(projectId: string): Promise<Loaded | undefined> {
    const database = this.#options.database;
    const latest = await this.#options.open(projectId);
    if (latest === undefined) {
      return undefined;
    }
    const mark = this.#stands(projectId, latest, snapshotMark(database, projectId));
    const all = effectsAfter(database, projectId, 0).effects;
    const restoreAt = [...all].reverse().find((effect) => isRestore(effect.op) && effect.seq > (mark?.seq ?? 0));
    const documents = restoreAt === undefined
      ? latest
      : await this.#options.openAt(projectId, (restoreAt.op as { revision: string }).revision);
    if (documents === undefined) {
      return undefined;
    }
    const now = this.#now();
    const entry: Loaded = {
      authority: undefined as unknown as ProjectAuthority,
      base: { seq: 0, revision: null, files: new Map(), notes: new Map() },
      snapshotSeq: mark?.seq ?? 0,
      lastEdit: now,
      lastSnapshot: mark?.at ?? now,
      lastTouch: now,
      unreadable: documents.unreadable,
      owedBytes: new Map(),
      settledBytes: [],
    };
    entry.authority = this.#authorityFrom(projectId, entry, documents.files, 0);
    const replayFrom = Math.max(mark?.seq ?? 0, restoreAt?.seq ?? 0);
    entry.base = {
      seq: replayFrom,
      revision: documents.revision ?? mark?.revision ?? null,
      files: entry.authority.serialize(),
      notes: entry.authority.notes(),
    };
    if (mark === undefined && documents.revision !== undefined) {
      markSnapshot(database, projectId, { seq: 0, revision: documents.revision, at: now });
    }
    let skipped = 0;
    for (const effect of all) {
      const document = effect.document as KernelDocument;
      const op = effect.op as KernelOp;
      if (isRestore(op)) {
        entry.authority.noteWritten({ doc: "project" }, { op: RESTORE_OP }, effect.seq);
        entry.authority.raiseFloor(effect.seq);
        continue;
      }
      const unfit = unfitForKernel(document, op, effect.derived);
      if (unfit !== undefined) {
        // Stored by a build that did not refuse it. It is not applied again and nothing it names
        // is read for transfers; the seq moves past it and the files it wrote stay marked, which
        // is all `noteWritten` does with an edit like this one.
        this.#options.log?.(
          `authority: ${projectId} did not apply logged edit ${effect.seq} from ${effect.accountId ?? "an unknown account"}: ${unfit}`,
        );
        entry.authority.noteWritten(document, op, effect.seq, effect.touched ?? []);
        continue;
      }
      if (effect.seq <= replayFrom) {
        entry.authority.noteWritten(document, op, effect.seq, effect.touched ?? []);
        // Kept until now in case the version holding them had not reached the disk; it has.
        for (const owed of this.#owedBy(projectId, effect.seq, document, op)) {
          entry.settledBytes.push({ transferId: owed.transferId, at: 0 });
        }
        continue;
      }
      const applied = entry.authority.replay({
        seq: effect.seq,
        clientId: effect.clientId,
        by: effect.by,
        document,
        op,
        ...(effect.derived === undefined ? {} : { derived: effect.derived }),
        at: new Date(effect.at).toISOString(),
      });
      if (!applied) skipped += 1;
      // Files an unsnapshotted operation named are still owed to the next version.
      this.#owe(projectId, entry, effect.seq, document, op, 0);
    }
    if (skipped > 0) {
      this.#options.log?.(`authority: ${projectId} reopened with ${skipped} logged edits that no longer applied`);
    }
    this.#loaded.set(projectId, entry);
    return entry;
  }

  /**
   * Take in what one applied edit says of files' bytes: the transfers it names are owed to the
   * next version, and for every path it speaks for, nothing an earlier edit said still is.
   *
   * ❗ **For each path, only the last edit that gave it bytes counts.** A transfer is written into
   * a version after the files the authority holds, so one named by an earlier edit landed on top
   * of a later edit's bytes: a file put inside its edit - or removed - after a transfer for it was
   * named was saved as the transfer. So an edit that puts a whole file, or names a transfer for an
   * asset's file, takes every older transfer for that path out of what is owed. What was kept of
   * one goes the way kept bytes go once a version holds them.
   *
   * And an asset's file that an edit to the asset gives bytes to is no longer whatever a whole
   * file left held at its path - a Studio back from offline sends a replaced asset that way. Held
   * on, it was written with every version, over the transfer's bytes in the one after.
   *
   * Called where an edit lands and where the log is applied again, so both say the same.
   */
  #owe(projectId: string, loaded: Loaded, seq: number, document: KernelDocument, op: KernelOp, at: number): OwedTransfer[] {
    const owes = this.#owedBy(projectId, seq, document, op);
    const spoken = new Set(owes.map((owed) => owed.path));
    const whole = wholeFileOf(document, op);
    if (whole !== undefined) spoken.add(whole);
    for (const [transferId, earlier] of loaded.owedBytes) {
      if (spoken.has(earlier.path) && !owes.some((owed) => owed.transferId === transferId)) {
        loaded.owedBytes.delete(transferId);
        loaded.settledBytes.push({ transferId, at });
      }
    }
    for (const owed of owes) {
      if (owed.ofAsset) loaded.authority.release(owed.path);
      loaded.owedBytes.set(owed.transferId, owed);
    }
    return owes;
  }

  /**
   * The transfers one edit names ({@link owedBy}), with a line in the log for each that will not
   * be written.
   *
   * ❗ **Never throws.** The kernel reads an edit for its transfers without asking whether the edit
   * is the shape it expects - an asset made with no `bytes` is `undefined.from` - and this is
   * called for every effect in the log each time a project is opened, and after an edit has been
   * written to the log and before anybody is told of it. A throw at the first was a project that
   * could not be opened again; at the second, an edit that landed and was answered as an error.
   * An edit that cannot be read for its transfers owes none.
   */
  #owedBy(projectId: string, seq: number, document: KernelDocument, op: KernelOp): OwedTransfer[] {
    try {
      return owedBy(document, op, (why) => {
        this.#options.log?.(`authority: ${projectId} edit ${seq} owes no bytes for its file: ${why}`);
      });
    } catch (error) {
      this.#options.log?.(
        `authority: ${projectId} edit ${seq} could not be read for the bytes it owes, and owes none: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  #authorityFrom(projectId: string, entry: Loaded, files: ReadonlyMap<string, unknown>, seq: number): ProjectAuthority {
    return new ProjectAuthority({
      files,
      seq,
      unreadable: entry.unreadable,
      clock: () => new Date(this.#now()).toISOString(),
      persist: (effect: ProjectEffect) => {
        appendEffect(this.#options.database, projectId, {
          seq: effect.seq,
          clientId: effect.clientId,
          accountId: entry.calling?.accountId ?? null,
          by: effect.by,
          document: effect.document,
          op: effect.op,
          ...(effect.derived === undefined ? {} : { derived: effect.derived }),
          touched: effect.touched,
          at: Date.parse(effect.at),
        });
      },
    });
  }
}

function isRestore(op: unknown): boolean {
  return typeof op === "object" && op !== null && (op as { op?: unknown }).op === RESTORE_OP;
}

function toDocEffect(stored: StoredEffect): DocEffect {
  return {
    seq: stored.seq,
    clientId: stored.clientId,
    accountId: stored.accountId,
    by: stored.by,
    document: stored.document,
    op: stored.op,
    ...(stored.derived === undefined ? {} : { derived: stored.derived }),
    at: new Date(stored.at).toISOString(),
  };
}
