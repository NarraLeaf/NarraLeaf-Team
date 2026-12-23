/**
 * The server as the authority over a team project's documents - all of them.
 *
 * This is the piece that makes Team the place a team project's current state lives, the way a
 * shared document service is. Every Studio sends an intent; this applies it, gives it the next
 * sequence number, and answers with the effect everybody then applies - or with a refusal. Nothing
 * reaches a Studio that the authority has not already done, and the authority depends on no
 * author's machine being there.
 *
 * **It applies with Studio's own code.** The project is a set of files - each held as the JSON it is
 * stored as, addressed by its project-relative path - and every operation goes through Studio's
 * kernel (`applyProjectOp`, bundled into studio-kernel/ by scripts/vendor-studio.mjs), which knows
 * which documents an operation reaches: deleting a character rewrites the rows that spoke it, a
 * paste carries the translations it derived. The server never models any of it.
 *
 * **Offline edits.** An intent may say which sequence number its author last saw (`basedOn`). Every
 * record an operation writes - its claim keys, from the kernel - remembers the sequence number that
 * last wrote it, and an intent based on an older state than a record it touches is refused as a
 * conflict rather than allowed to overwrite somebody's newer edit. Live intents carry no `basedOn`.
 *
 * **Durable first.** With a `persist` hook, an effect is handed to it after it applied cleanly and
 * before the authority's state moves; a throw there leaves the authority exactly as it was.
 */
import {
  applyProjectOp,
  fileClaimKey,
  isHeldFile,
  KERNEL_VERSION,
  projectOpClaimKeys,
  serializeProjectFile,
  type KernelDocument,
  type KernelOp,
  type KernelProjectView,
} from "../../studio-kernel/vendor/kernel.js";
import { fileNameFault } from "./filePath.js";
import { unfitForKernel } from "./opShape.js";
import { heldFileOf } from "./projectFiles.js";

/** Something an author asked for. */
export interface ProjectIntent {
  /**
   * Minted by the sender; with {@link accountId}, the idempotency key. A resend gets the first
   * answer again.
   */
  readonly clientId: string;
  /**
   * Whose intent this is. Half of the idempotency key: a client id is minted by a Studio and
   * nothing stops two of them minting the same one, or one guessing another's, and an answer
   * found under somebody else's id is an edit that was told it landed and did not.
   */
  readonly accountId?: string;
  /** Who is asking, as the session shows them. */
  readonly by: string;
  readonly document: KernelDocument;
  readonly op: KernelOp;
  /** Translations and takes a paste derived, which land with it. */
  readonly derived?: unknown;
  /** The sequence number of the state this was written against, for an edit made offline. */
  readonly basedOn?: number;
}

/** What the authority did. Every Studio applies it, the asker included. */
export interface ProjectEffect {
  readonly kind: "effect";
  readonly seq: number;
  readonly clientId: string;
  readonly by: string;
  readonly document: KernelDocument;
  /** The operation as applied, which every Studio applies in `seq` order. */
  readonly op: KernelOp;
  readonly derived?: unknown;
  /** Every file the operation wrote. */
  readonly touched: readonly string[];
  /** When it was applied, as the authority's clock read it. */
  readonly at: string;
}

export type ProjectRefusalReason =
  /** The operation does not apply to the project as it stands, or names a verb this kernel lacks. */
  | "rejected"
  /** It named records that are gone, and nothing was written. */
  | "nothing-there"
  /** An offline edit to records somebody changed after `basedOn`. */
  | "conflict";

export interface ProjectRefusal {
  readonly kind: "refusal";
  readonly clientId: string;
  readonly reason: ProjectRefusalReason;
  readonly detail?: string;
  /** For a conflict: the records that changed after `basedOn`. */
  readonly conflicts?: readonly string[];
}

export type ProjectAnswer = ProjectEffect | ProjectRefusal;

/** An effect read back from the log, to apply again on reopening. */
export interface RecordedProjectEffect {
  /** The files it wrote, when the log kept them. */
  readonly touched?: readonly string[];
  readonly seq: number;
  readonly clientId: string;
  readonly by: string;
  readonly document: KernelDocument;
  readonly op: KernelOp;
  readonly derived?: unknown;
  readonly at: string;
}

export interface ProjectAuthorityInput {
  /** The project's documents, by project-relative path, as the authority starts from them. */
  readonly files: ReadonlyMap<string, unknown>;
  /** The sequence number those documents stand at. */
  readonly seq?: number;
  readonly clock?: () => string;
  readonly persist?: (effect: ProjectEffect) => void;
  /**
   * Everything before this seq was replaced at once - a restore. A whole file sent from before it
   * collides with it, whatever wrote the file since.
   */
  readonly floor?: number;
  /**
   * Documents the project has and this server could not read, with why. They are not held here, so
   * an operation that would read one is refused by name rather than told there is no such file.
   */
  readonly unreadable?: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
}

/** A file held only as a note: too large to hold, or with its bytes still on their way. */
export interface HeldFileNote {
  readonly digest: string;
  readonly size: number;
  /** Set while the bytes are on their way, as the transfer bringing them. */
  readonly transferId?: string;
}

/** A document of asset records, keyed by asset id: one per type of asset. */
const ASSET_RECORDS = /^assets\/assets\.metadata\.[^/]+\.json$/;

/** How many effects are kept in memory for {@link ProjectAuthority.since}. */
const MEMORY_LOG_LIMIT = 5000;

/**
 * How much those effects may weigh together, as the JSON they are written as.
 *
 * The count alone is not a bound: an edit may be DOC_INTENT_LIMIT, so five thousand of them is
 * most of half a gigabyte for one project. Eighty-four of the largest an edit can be, which for
 * edits of the size people make is every one the count would have kept anyway.
 */
const MEMORY_LOG_BYTES = 8 * 1024 * 1024;

/**
 * How many answers are remembered so that a resend gets its first answer.
 *
 * A resend follows a socket that dropped, within moments, so it is the newest answers that are
 * ever asked for again. An effect is answerable from the log for as long as the log keeps it
 * (./manager.ts asks there first), so what this is really for is refusals, which are written
 * nowhere else - and a refusal decided again is, at worst, the same refusal.
 */
const ANSWERED_LIMIT = 1024;

/**
 * How much the remembered answers may weigh together, as JSON.
 *
 * An answer carries the edit it answers, and a refusal carries the kernel's sentence about it,
 * either of which may be the size of the edit. Kept for as long as the project stayed loaded,
 * as they used to be, distinct large edits were heap for whoever sent them to spend.
 */
const ANSWERED_BYTES = 4 * 1024 * 1024;

/** Weighed once: an effect is both an answer and an entry in the log, and is the same object in each. */
const WEIGHTS = new WeakMap<ProjectAnswer, number>();

/** What an answer weighs: the length of its JSON, which is not what it occupies but moves with it. */
function weightOf(answer: ProjectAnswer): number {
  let bytes = WEIGHTS.get(answer);
  if (bytes === undefined) {
    bytes = JSON.stringify(answer).length;
    WEIGHTS.set(answer, bytes);
  }
  return bytes;
}

/** What an intent's answer is remembered under: the account and the id it minted. */
function answerKey(intent: ProjectIntent): string {
  // A NUL between them, which neither an account id nor anything JSON carried as text can be
  // confused across: "a" + "bc" and "ab" + "c" are different keys.
  return `${intent.accountId ?? ""}\u0000${intent.clientId}`;
}

export class ProjectAuthority {
  /** Which kernel the documents here are applied with. A Studio on another one is refused. */
  static readonly kernelVersion = KERNEL_VERSION;

  #files: Map<string, unknown>;
  readonly #unreadable: Map<string, string>;
  readonly #log: Array<{ effect: ProjectEffect; bytes: number }> = [];
  #logBytes = 0;
  /** In the order they were given, which is the order they are let go of. */
  readonly #answered = new Map<string, { answer: ProjectAnswer; bytes: number }>();
  #answeredBytes = 0;
  readonly #written = new Map<string, number>();
  readonly #clock: () => string;
  readonly #persist: ((effect: ProjectEffect) => void) | undefined;
  #seq: number;
  #floor: number;

  constructor(input: ProjectAuthorityInput) {
    this.#files = new Map([...input.files].map(([path, value]) => [path, structuredClone(value)]));
    this.#unreadable = new Map((input.unreadable ?? []).map(({ path, reason }) => [path, reason]));
    this.#seq = input.seq ?? 0;
    this.#floor = input.floor ?? 0;
    this.#clock = input.clock ?? (() => new Date().toISOString());
    this.#persist = input.persist;
  }

  get seq(): number {
    return this.#seq;
  }

  /** The paths of every document held. */
  paths(): readonly string[] {
    return [...this.#files.keys()];
  }

  /**
   * The ids of the assets a project's records name, from the documents that hold those records.
   *
   * An asset's bytes are not held here - they live in the repository, under a folder made from the
   * asset's id - so {@link paths} does not say where they are. Whoever needs to know which paths
   * of the project are taken asks this as well.
   */
  assetIds(): string[] {
    const ids: string[] = [];
    for (const [path, value] of this.#files) {
      if (ASSET_RECORDS.test(path) && typeof value === "object" && value !== null && !isHeldFile(value)) {
        ids.push(...Object.keys(value));
      }
    }
    return ids;
  }

  /**
   * The project's documents this server cannot read: not among {@link paths}, and still the
   * project's. A version is saved around them. One that is replaced whole, or removed, is no longer
   * here.
   */
  unreadable(): ReadonlySet<string> {
    return new Set(this.#unreadable.keys());
  }

  /** A copy of one document, or undefined. */
  file(path: string): unknown {
    const value = this.#files.get(path);
    return value === undefined ? undefined : structuredClone(value);
  }

  /**
   * Every file as it is written to disk - documents as the editor writes them, whole files as their
   * text or bytes - which is what a snapshot commits. A file held only as a note is not here: see
   * {@link notes}.
   */
  serialize(): Map<string, string | Buffer> {
    const out = new Map<string, string | Buffer>();
    for (const [path, value] of this.#files) {
      if (!isHeldFile(value)) {
        out.set(path, serializeProjectFile(path, value));
      } else if ("encoding" in value) {
        out.set(path, value.encoding === "utf8" ? value.data : Buffer.from(value.data, "base64"));
      }
    }
    return out;
  }

  /** One file as it is written to disk, or a note for one held only as a note, or undefined. */
  contentOf(path: string): { bytes: Buffer } | { note: HeldFileNote } | undefined {
    const value = this.#files.get(path);
    if (value === undefined) return undefined;
    if (!isHeldFile(value)) return { bytes: Buffer.from(serializeProjectFile(path, value), "utf8") };
    if ("encoding" in value) return { bytes: Buffer.from(value.data, value.encoding) };
    return { note: this.notes().get(path)! };
  }

  /** The files held only as a note of their digest, by path. */
  notes(): Map<string, HeldFileNote> {
    const out = new Map<string, HeldFileNote>();
    for (const [path, value] of this.#files) {
      if (!isHeldFile(value)) continue;
      if ("stored" in value) out.set(path, { ...value.stored });
      else if ("blob" in value) out.set(path, { digest: value.blob.digest, size: value.blob.size, transferId: value.blob.transferId });
    }
    return out;
  }

  /**
   * The bytes a whole file's transfer named have been written into a saved version: hold them (or,
   * when large, a note that the version has them) instead of the transfer. Not an edit - the file's
   * content is what it already was - so nothing is logged and the seq does not move.
   */
  settle(path: string, transferId: string, bytes: Buffer): void {
    const value = this.#files.get(path);
    if (isHeldFile(value) && "blob" in value && value.blob.transferId === transferId) {
      this.#files.set(path, heldFileOf(bytes));
    }
  }

  /**
   * Let go of a whole file held at a path whose bytes now come another way: an edit to the asset
   * it is the file of has named a transfer for them. Not an edit - the project's records are what
   * they were - so nothing is logged and the seq does not move. What last wrote the path is
   * remembered still, for an offline edit that is older than it.
   */
  release(path: string): void {
    if (isHeldFile(this.#files.get(path))) {
      this.#files.delete(path);
    }
  }

  /** The sequence number that last wrote one record, or zero. */
  lastWrite(key: string): number {
    const written = this.#written.get(key) ?? 0;
    return key.startsWith("file:") ? Math.max(written, this.#floor) : written;
  }

  /** Everything applied after `seq` that memory still holds, or undefined when it reaches further back. */
  since(seq: number): readonly ProjectEffect[] | undefined {
    const oldest = this.#log[0]?.effect;
    if (oldest !== undefined && oldest.seq > seq + 1) {
      return undefined;
    }
    return this.#log.map((entry) => entry.effect).filter((effect) => effect.seq > seq);
  }

  /** How much is held of what was answered and applied, for a test and for an operator's status. */
  remembered(): { answers: number; answerBytes: number; effects: number; effectBytes: number } {
    return { answers: this.#answered.size, answerBytes: this.#answeredBytes, effects: this.#log.length, effectBytes: this.#logBytes };
  }

  /**
   * Apply one intent, or refuse it. All or nothing.
   *
   * A resend - the same account, the same client id - gets the answer the first one got, for as
   * long as that is remembered here. See {@link ANSWERED_LIMIT} for how long that is and why it
   * need not be longer.
   */
  submit(intent: ProjectIntent): ProjectAnswer {
    const key = answerKey(intent);
    const earlier = this.#answered.get(key);
    if (earlier !== undefined) {
      return earlier.answer;
    }
    const answer = this.#decide(intent);
    const bytes = weightOf(answer);
    this.#answered.set(key, { answer, bytes });
    this.#answeredBytes += bytes;
    for (const [oldest, held] of this.#answered) {
      // The newest stays whatever it weighs: it is the one a resend is about to ask for.
      if (oldest === key || (this.#answered.size <= ANSWERED_LIMIT && this.#answeredBytes <= ANSWERED_BYTES)) {
        break;
      }
      this.#answered.delete(oldest);
      this.#answeredBytes -= held.bytes;
    }
    return answer;
  }

  /**
   * Apply an effect read back from the log, without asking anything of it but one thing. One that
   * no longer applies is skipped and answered false; the seq moves either way.
   *
   * The one thing is what {@link unfitForKernel} asks of an intent as it arrives. The log may hold
   * an effect written by a build that did not ask, and applying that again would do to this process
   * at every start what it did the first time; so it is skipped like an effect that no longer
   * applies, before the kernel sees any of it.
   */
  replay(effect: RecordedProjectEffect): boolean {
    this.#seq = Math.max(this.#seq, effect.seq);
    if (unfitForKernel(effect.document, effect.op, effect.derived) !== undefined) {
      return false;
    }
    this.#note(effect.document, effect.op, effect.seq, effect.touched);
    const work = this.#working(effect.document);
    try {
      applyProjectOp(work.view, effect.document, structuredClone(effect.op), { now: effect.at },
        effect.derived === undefined ? undefined : structuredClone(effect.derived));
    } catch {
      return false;
    }
    work.commit();
    this.#note(effect.document, effect.op, effect.seq, [...work.touched]);
    this.#remember({ kind: "effect", ...effect, touched: [...work.touched] });
    return true;
  }

  /** Remember which records (and files) an effect already in the snapshot wrote, without applying it. */
  noteWritten(document: KernelDocument, op: KernelOp, seq: number, touched: readonly string[] = []): void {
    this.#seq = Math.max(this.#seq, seq);
    // The kernel is asked which records an operation writes, so one it must not be handed (see
    // {@link replay}) is remembered by the files it touched alone.
    if (unfitForKernel(document, op) !== undefined) {
      for (const path of touched) this.#written.set(fileClaimKey(path), seq);
      return;
    }
    this.#note(document, op, seq, touched);
  }

  /** Everything up to `seq` was replaced at once (a restore): see {@link ProjectAuthorityInput.floor}. */
  raiseFloor(seq: number): void {
    this.#floor = Math.max(this.#floor, seq);
  }

  #note(document: KernelDocument, op: KernelOp, seq: number, touched: readonly string[] = []): void {
    for (const key of [...claimKeys(document, op), ...touched.map(fileClaimKey)]) {
      this.#written.set(key, seq);
    }
  }

  /**
   * A copy-on-write view: documents an operation reads are copied the first time it touches them,
   * so a throw halfway leaves the real ones untouched and a success swaps in only what changed.
   * The cost is the documents an operation reaches, never the whole project.
   */
  #working(document: KernelDocument): { view: KernelProjectView; touched: Set<string>; commit(): void } {
    const copies = new Map<string, unknown>();
    const deleted = new Set<string>();
    const touched = new Set<string>();
    const files = this.#files;
    const unreadable = this.#unreadable;
    const view: KernelProjectView = {
      get: (path) => {
        if (deleted.has(path)) return undefined;
        if (copies.has(path)) return copies.get(path);
        const value = files.get(path);
        if (value === undefined) {
          // A whole file put over it needs nothing of what was there.
          if (unreadable.has(path) && document.doc !== "file") {
            throw new Error(`this server cannot read ${path}, so it cannot edit it: ${unreadable.get(path)}`);
          }
          return undefined;
        }
        const copy = structuredClone(value);
        copies.set(path, copy);
        return copy;
      },
      set: (path, value) => {
        deleted.delete(path);
        copies.set(path, value);
        touched.add(path);
      },
      delete: (path) => {
        copies.delete(path);
        deleted.add(path);
        touched.add(path);
      },
    };
    return {
      view,
      touched,
      commit: () => {
        for (const [path, value] of copies) files.set(path, value);
        for (const path of deleted) files.delete(path);
        for (const path of touched) unreadable.delete(path);
      },
    };
  }

  #remember(effect: ProjectEffect): void {
    const bytes = weightOf(effect);
    this.#log.push({ effect, bytes });
    this.#logBytes += bytes;
    let drop = 0;
    // The newest stays whatever it weighs, as the newest answer does.
    while (drop < this.#log.length - 1 && (this.#log.length - drop > MEMORY_LOG_LIMIT || this.#logBytes > MEMORY_LOG_BYTES)) {
      this.#logBytes -= this.#log[drop]!.bytes;
      drop += 1;
    }
    if (drop > 0) {
      this.#log.splice(0, drop);
    }
  }

  #decide(intent: ProjectIntent): ProjectAnswer {
    const refuse = (reason: ProjectRefusalReason, extra: Partial<ProjectRefusal> = {}): ProjectRefusal => ({
      kind: "refusal",
      clientId: intent.clientId,
      reason,
      ...extra,
    });

    // Asked here as well as where an intent arrives (src/team/methods/doc.ts), because this is
    // the last thing between any caller and the kernel, and the check costs one walk of the edit.
    const unfit = unfitForKernel(intent.document, intent.op, intent.derived);
    if (unfit !== undefined) {
      return refuse("rejected", { detail: unfit });
    }

    const keys = claimKeys(intent.document, intent.op);
    if (intent.basedOn !== undefined) {
      const basedOn = intent.basedOn;
      const conflicts = keys.filter((key) => this.lastWrite(key) > basedOn);
      if (conflicts.length > 0) {
        return refuse("conflict", { conflicts });
      }
    }

    const at = this.#clock();
    const work = this.#working(intent.document);
    let applied: { changed: boolean; touched: string[] };
    try {
      applied = applyProjectOp(work.view, intent.document, structuredClone(intent.op), { now: at },
        intent.derived === undefined ? undefined : structuredClone(intent.derived));
    } catch (error) {
      return refuse("rejected", { detail: error instanceof Error ? error.message : String(error) });
    }
    if (!applied.changed) {
      return refuse("nothing-there");
    }
    // A file this edit brings into being, under whatever verb: a story is a file in a folder
    // named by the story's id, and the id is whatever the edit said. Asked of what the kernel
    // touched rather than of each verb, so that a verb this file has never heard of is asked too.
    // Only of a file that was not there: an edit to one the project already holds is not refused
    // for what somebody once called it. See ./filePath.ts.
    for (const path of applied.touched) {
      if (!this.#files.has(path) && work.view.get(path) !== undefined) {
        const fault = fileNameFault(path);
        if (fault !== undefined) {
          return refuse("rejected", { detail: fault });
        }
      }
    }

    const effect: ProjectEffect = {
      kind: "effect",
      seq: this.#seq + 1,
      clientId: intent.clientId,
      by: intent.by,
      document: intent.document,
      op: structuredClone(intent.op),
      ...(intent.derived === undefined ? {} : { derived: structuredClone(intent.derived) }),
      touched: applied.touched,
      at,
    };
    this.#persist?.(effect);
    work.commit();
    this.#seq = effect.seq;
    for (const key of [...keys, ...applied.touched.map(fileClaimKey)]) {
      this.#written.set(key, this.#seq);
    }
    this.#remember(effect);
    return effect;
  }
}

function claimKeys(document: KernelDocument, op: KernelOp): readonly string[] {
  try {
    return projectOpClaimKeys(document, op);
  } catch {
    return [];
  }
}
