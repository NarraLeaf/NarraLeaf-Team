/**
 * The bytes a live session carries, while they are on their way.
 *
 * A live session is people editing one project at the same time, and most of what they say to each
 * other is small enough to state: a line of prose, a character record, an entry in a translation
 * library. An asset is a file, and a file is not a statement. So a machine that has one and a
 * machine that wants it need somewhere to put it down, and this is that place.
 *
 * ## Why this server holds them at all
 *
 * It did not, once. Files were cut into sixteen-kilobyte pieces and pushed through the room's
 * message topic, which made this server a relay and nothing more. That bought three properties
 * worth naming, because everything below is written to keep them:
 *
 *  1. **Nothing accumulates**, so nothing has to be swept.
 *  2. **A cancelled transfer leaves nothing behind**, because there was nowhere for it to be left.
 *  3. **Being in the room is the whole of the authorisation**, because the room was the channel.
 *
 * What it cost was the thing itself. A message channel's throughput is messages rather than bytes,
 * base64 puts a third more on the wire than there is on disk, and both machines had to hold the
 * whole file in memory - so the largest file a session could carry was a limit about memory
 * wearing the clothes of a limit about files, and it stopped at thirty-two megabytes, which is
 * under the size of a single piece of video in an ordinary visual novel.
 *
 * So the bytes land here, and the three properties are kept by construction rather than by
 * accident:
 *
 *  1. **Nothing outlives the run.** {@link TeamBlobStore.open} empties the whole directory before
 *     it serves anything. Rooms are held in memory and end when this process does (see
 *     src/team/presence.ts), so a file on disk at startup belongs to a room that no longer exists -
 *     there is no question of ownership to get wrong. What outlives a *room* but not the run is
 *     deliberate and is the whole of resumability: a transfer interrupted by a reconnect, by a
 *     session ending, or by Studio being restarted goes on from the byte it reached.
 *  2. **A cancel deletes the object**, and a cancel already exists - deleting the arriving asset is
 *     how a person cancels an import, and every machine in the room applies it. Anything that
 *     escapes that (the machine that would have deleted it crashed) is taken by
 *     {@link TeamBlobStore.sweep}, which is a policy an operator can read: bytes nobody has touched
 *     for a day are bytes nobody is coming back for.
 *  3. **Authorisation is unchanged in substance.** A request must carry a bearer token *and* name a
 *     client instance that this server currently knows to be on that project - which is to say, a
 *     window of that account, connected right now, with that project open. That is strictly more
 *     than "signed in", it is what the room's own membership is made of, and it survives the room
 *     ending, which is what makes resuming across a session boundary expressible at all.
 *
 * ## What an object is, now that it is kept
 *
 * A relay could not be wrong about a file, because it never had one. A store can, in three ways,
 * and each is closed here rather than at the door:
 *
 *  - **An object belongs to the installation that reserved it.** Being in the room lets a machine
 *    read; it does not make every machine in the room the author of every file in it. Only its
 *    holder appends to an object (see {@link BlobHolder}), and who may drop one is the door's to
 *    say, with the holder this store gives it.
 *  - **A name is used once.** A name that has been reserved is not reserved again, even after its
 *    object has gone: an operation that named a transfer goes on naming it, and a name that could be
 *    emptied and filled again would let it mean other bytes. See {@link BLOB_NAMES_REMEMBERED}.
 *  - **What is whole is what was promised.** The digest a reservation announces is kept as the
 *    bytes arrive, and an object that does not hash to it is dropped at its last byte rather than
 *    called complete. The project authorities copy a whole object into a project's next version, so
 *    "complete" is a statement this server acts on and not only one it relays.
 *
 * ## What bounds this
 *
 * A per-project reservation, and nothing per file. That inversion is the point: the old limit had
 * to be small because it was really a limit on two machines' heap, and the new one can be generous
 * because it is a limit on this server's disk. An author dropping a two-hundred-megabyte video into
 * a session is an ordinary thing to do and is now an ordinary thing to happen; an author dropping
 * four gigabytes of them into one project at once is told so, by name, before the operation that
 * names them is ever stated.
 *
 * And a count beside the bytes, because an object costs something whatever it weighs: see
 * {@link BLOB_PROJECT_TRANSFERS}.
 */
import { createHash, randomUUID, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";

/** Where the objects go, under the storage root. */
const DIRECTORY = "live-blobs";

/**
 * The most one project may have reserved at once.
 *
 * **A bound on this server's disk, which is what makes it statable.** The figure it replaces was a
 * bound on two machines' memory, so it had to be small enough for the smallest machine in the room
 * and could not be raised without making transfers fail rather than making them slower. This one
 * costs a directory an operator can look at, and four gigabytes is several videos and every other
 * kind of asset a project has, at once, waiting to be collected.
 *
 * ⚠ It counts what has been **reserved**, not what has arrived. A reservation is made before the
 * operation naming a file is stated, which is the only moment a refusal can still be a refusal
 * rather than a half-finished import - see {@link TeamBlobStore.reserve}.
 */
export const BLOB_PROJECT_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * The most objects one project may have here at once, whatever they weigh.
 *
 * {@link BLOB_PROJECT_BYTES} counts bytes, and a file of no bytes has none: each such reservation
 * was free, and each makes a file in a directory and an entry in a map that stay for a day. So the
 * number of objects is counted as well.
 *
 * Sixty-five thousand five hundred and thirty-six, which is the byte budget in files of 64 KiB. A
 * line of recorded voice is about that, it is the smallest thing a project imports by the tens of
 * thousands, and an object stays here until it is dropped or swept, so a day of importing is what
 * has to fit. A project that would meet this with honest files meets the byte budget at the same
 * moment; only files far smaller than any asset reach it first.
 */
export const BLOB_PROJECT_TRANSFERS = 65_536;

/**
 * How many used names are remembered for one project.
 *
 * A name is refused once it has been used, so that a transfer an operation named cannot be dropped
 * and reserved again as other bytes. That needs a memory of names whose objects have gone, and a
 * memory that only grows is a thing an account with a loop can fill.
 *
 * As many as a project may have open at once ({@link BLOB_PROJECT_TRANSFERS}), kept oldest first.
 * Every object that is here is remembered by being here, so this is the names of objects that have
 * gone, and one is forgotten only after sixty-five thousand other objects of the same project have
 * gone since. At two hundred bytes a name that is 13 MiB for a project that is being worked hard
 * at filling it, and nothing for one that is not.
 *
 * ⚠ So "once" has an end, and it is this number. A name forgotten here can be reserved again, by
 * whoever is willing to reserve and drop that many others first.
 */
export const BLOB_NAMES_REMEMBERED = BLOB_PROJECT_TRANSFERS;

/**
 * How long an object nobody touches is kept.
 *
 * The backstop rather than the mechanism: objects are normally deleted the moment a transfer is
 * cancelled or every machine has collected it, and this is for the ones where the machine that
 * would have said so is not there any more. Long enough that an author who closes a laptop over
 * lunch resumes rather than restarts, short enough to be a sentence an operator can be told.
 */
export const BLOB_KEEP_MS = 24 * 60 * 60 * 1000;

/** How often the backstop runs. */
export const BLOB_SWEEP_MS = 60 * 60 * 1000;

/**
 * How long a reader waits for a byte that never comes.
 *
 * A reader that has caught up with a writer is held rather than answered, so that a file arrives on
 * the far machine as it arrives here rather than a poll at a time. That is only safe with an end to
 * it: the writer may be a Studio that has been closed, and a held response is a socket. When this
 * elapses the reader is answered with what there is and told the object is short, which is exactly
 * what it is told after a lost connection - so there is one resumption path rather than two.
 */
export const BLOB_STALL_MS = 30 * 1000;

/** What a caller is told about an object. */
export interface BlobDescription {
  /** How long the whole file is, as the machine that reserved it said. */
  readonly length: number;
  /** What the whole file must hash to: SHA-256, in hex. Checked here as the last byte lands. */
  readonly digest: string;
  /** How many bytes have arrived. */
  readonly received: number;
  /** Whether every byte has, and they hash to {@link digest}. */
  readonly complete: boolean;
}

/**
 * Who reserved an object: the account, and the installation of theirs that asked.
 *
 * Both, because an installation's id is a name its client chose. This server holds an id to one
 * account for as long as it is announced (see src/team/presence.ts) and no longer, so the id alone
 * would hand an object to whoever announced that id next.
 */
export interface BlobHolder {
  /** The account's id, which does not change when its username does. */
  readonly account: string;
  readonly instance: string;
}

/** Whether a digest is one this store can hold an object to: SHA-256, as sixty-four hex digits. */
export function isBlobDigest(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(value);
}

/** What no bytes at all hash to. */
const EMPTY_DIGEST = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Why a reservation was not made. */
export type BlobRefusal =
  /** This project has reserved as much as it may. */
  | { readonly kind: "quota"; readonly reserved: number; readonly limit: number }
  /** This project has as many objects here as it may, whatever they weigh. */
  | { readonly kind: "count"; readonly limit: number }
  /** Something is already here under that name, and it is not the same thing from the same machine. */
  | { readonly kind: "taken" }
  /** That name has been used by an object that has since gone. */
  | { readonly kind: "used" }
  /** A file of no bytes was promised to hash to something other than what nothing hashes to. */
  | { readonly kind: "digest" };

/** What one object is, while this process is running. */
interface BlobEntry {
  readonly project: string;
  readonly transfer: string;
  readonly length: number;
  readonly digest: string;
  readonly path: string;
  readonly holder: BlobHolder;
  /**
   * The digest of what has arrived so far. Appends land in order and nowhere else, so this is the
   * file's own digest at its last byte without the file being read back.
   */
  readonly hash: Hash;
  /** True once every byte is here and they hash to `digest`. What "complete" means. */
  verified: boolean;
  received: number;
  touchedAt: number;
  /** Set while a request is appending, so two writers cannot interleave into one file. */
  writing: boolean;
  /** Readers parked at the end of the file, woken by an append or by the object going. */
  waiting: (() => void)[];
  /** True once the object has been dropped, so a parked reader stops rather than waits out its stall. */
  gone: boolean;
}

/** The two numbers of a store that a test needs to be able to reach without making them. */
export interface BlobLimits {
  /** See {@link BLOB_PROJECT_TRANSFERS}. */
  readonly transfers: number;
  /** See {@link BLOB_NAMES_REMEMBERED}. */
  readonly remembered: number;
}

/** An append that was not taken, and what the writer should do about it. */
export type BlobAppendOutcome =
  | { readonly ok: true; readonly received: number }
  /** The writer is not where it thinks it is. `received` is where it actually is. */
  | { readonly ok: false; readonly kind: "offset"; readonly received: number }
  /** More bytes than were reserved. The writer is sending a different file. */
  | { readonly ok: false; readonly kind: "over" }
  /** Every byte arrived and they are not the file that was reserved. The object has been dropped. */
  | { readonly ok: false; readonly kind: "digest" }
  /** The writer is not the installation that reserved this object. */
  | { readonly ok: false; readonly kind: "holder" }
  /** Somebody else is appending to this object right now. */
  | { readonly ok: false; readonly kind: "busy" }
  /** No such object; it was dropped, or this server has been restarted. */
  | { readonly ok: false; readonly kind: "gone" };

/**
 * The objects, and the directory under them.
 *
 * Opened rather than constructed, because opening empties the directory and that is not something a
 * constructor should do quietly.
 */
export class TeamBlobStore {
  private readonly entries = new Map<string, BlobEntry>();
  /** The names each project has used, oldest first. See {@link BLOB_NAMES_REMEMBERED}. */
  private readonly used = new Map<string, Set<string>>();
  private timer: NodeJS.Timeout | undefined;
  private readonly completed = new Set<(project: string, transfer: string) => void>();

  private constructor(
    private readonly directory: string,
    private readonly limits: BlobLimits,
  ) {}

  /**
   * Take the directory over, discarding whatever a previous run left in it.
   *
   * ⚠ **The emptying is the design, not tidiness.** What an object belongs to is a room, and rooms
   * are in memory - so every object on disk at this moment belongs to a room that ended when the
   * process holding it did. Keeping them would mean inventing an owner for them.
   */
  public static async open(root: string, limits: Partial<BlobLimits> = {}): Promise<TeamBlobStore> {
    const directory = join(resolve(root), DIRECTORY);
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    const store = new TeamBlobStore(directory, {
      transfers: limits.transfers ?? BLOB_PROJECT_TRANSFERS,
      remembered: limits.remembered ?? BLOB_NAMES_REMEMBERED,
    });
    store.timer = setInterval(() => {
      void store.sweep();
    }, BLOB_SWEEP_MS);
    // Never a reason to keep this process alive on its own.
    store.timer.unref();
    return store;
  }

  /**
   * Be told whenever an object becomes whole. What the project authorities use to copy a file an
   * edit named somewhere that outlives this store, before the next saved version takes it.
   */
  public onComplete(listener: (project: string, transfer: string) => void): () => void {
    this.completed.add(listener);
    return () => this.completed.delete(listener);
  }

  /** Stop sweeping. What shutting down does; the directory is emptied by the next `open`. */
  public close(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const entry of this.entries.values()) {
      entry.gone = true;
      this.wake(entry);
    }
    this.entries.clear();
  }

  /**
   * Put an object's name and length down before any of it is sent.
   *
   * **Separate from the first append on purpose.** This is the only moment at which "there is no
   * room for this file" can be a refusal rather than a half-finished import: the machine holding
   * the file asks here, and only states the operation that names the file once it has an answer. A
   * store that counted bytes as they landed would have every other machine already holding a record
   * for a file that is never going to arrive.
   *
   * Asking twice for the same object with the same length and digest is the same reservation - a
   * client that lost its connection between reserving and sending must be able to say it again
   * without being told the name is taken. From the same installation, that is: the same words
   * from another machine are another machine claiming a file it did not offer.
   *
   * ⚠ **Everything that can refuse is settled before anything is awaited.** Two requests for one
   * name are two calls of this, and the second must find the first's entry rather than the gap
   * the first left while it was making a file. So the entry goes into the map before the directory
   * is touched.
   */
  public async reserve(input: {
    project: string;
    transfer: string;
    length: number;
    digest: string;
    by: BlobHolder;
  }): Promise<{ ok: true; description: BlobDescription } | { ok: false; refusal: BlobRefusal }> {
    const key = keyOf(input.project, input.transfer);
    const already = this.entries.get(key);
    if (already !== undefined) {
      if (
        already.length !== input.length ||
        already.digest.toLowerCase() !== input.digest.toLowerCase() ||
        !sameHolder(already.holder, input.by)
      ) {
        return { ok: false, refusal: { kind: "taken" } };
      }
      already.touchedAt = Date.now();
      return { ok: true, description: describe(already) };
    }
    if (this.used.get(folded(input.project))?.has(folded(input.transfer)) === true) {
      return { ok: false, refusal: { kind: "used" } };
    }
    if (input.length === 0 && input.digest.toLowerCase() !== EMPTY_DIGEST) {
      // There is no last byte to check it at, so it is checked here: it is whole already.
      return { ok: false, refusal: { kind: "digest" } };
    }

    const reserved = this.reservedFor(input.project);
    if (reserved + input.length > BLOB_PROJECT_BYTES) {
      return {
        ok: false,
        refusal: { kind: "quota", reserved, limit: BLOB_PROJECT_BYTES },
      };
    }
    if (this.heldFor(input.project) >= this.limits.transfers) {
      return { ok: false, refusal: { kind: "count", limit: this.limits.transfers } };
    }

    // Under the folded name, so that the file and the key are one name on every host. On a host
    // that folds case `ABC` opened for writing is `abc` emptied, and the key is what stops a second
    // reservation getting this far.
    const directory = join(this.directory, safeSegment(folded(input.project)));
    const path = join(directory, safeSegment(folded(input.transfer)));
    const entry: BlobEntry = {
      project: input.project,
      transfer: input.transfer,
      length: input.length,
      digest: input.digest,
      path,
      holder: { account: input.by.account, instance: input.by.instance },
      hash: createHash("sha256"),
      verified: input.length === 0,
      received: 0,
      touchedAt: Date.now(),
      // Until its file exists. An append that arrived first would find nothing to open.
      writing: true,
      waiting: [],
      gone: false,
    };
    this.entries.set(key, entry);

    try {
      await mkdir(directory, { recursive: true });
      // Made now rather than on the first append, so that a reader may open an object that has
      // been reserved and nothing more, and be held at its end rather than told it does not exist.
      const handle = await open(path, "w");
      await handle.close();
    } catch (error) {
      // No file, so no object. The name is used all the same: whoever asked will ask under another.
      entry.gone = true;
      this.entries.delete(key);
      this.remember(entry.project, entry.transfer);
      this.wake(entry);
      throw error;
    } finally {
      entry.writing = false;
    }
    if (entry.gone) {
      // Dropped while its file was being made, so the drop found nothing to delete.
      await rm(path, { force: true });
    }
    return { ok: true, description: describe(entry) };
  }

  /** Who reserved an object, or undefined for one that is not here. What the door asks before a drop. */
  public holderOf(project: string, transfer: string): BlobHolder | undefined {
    return this.entries.get(keyOf(project, transfer))?.holder;
  }

  /** What is known about an object, or undefined for one this run has never held. */
  public describe(project: string, transfer: string): BlobDescription | undefined {
    const entry = this.entries.get(keyOf(project, transfer));
    return entry === undefined ? undefined : describe(entry);
  }

  /**
   * Take bytes in at the end of an object.
   *
   * **Appends rather than writes at an offset**, and refuses one that does not start where the file
   * ends. A writer that has reconnected asks what it has landed and goes on from there, so an
   * offset that disagrees is a writer that is confused rather than one that is early - and writing
   * into the middle of a file that has a hole in it would produce something that hashes to nothing.
   *
   * Backpressure is the stream's own: the source is paused whenever the disk is behind, which is
   * the whole of the flow control here and the reason there is no chunk count to tune.
   */
  public async append(input: {
    project: string;
    transfer: string;
    offset: number;
    source: Readable;
    by: BlobHolder;
  }): Promise<BlobAppendOutcome> {
    const entry = this.entries.get(keyOf(input.project, input.transfer));
    if (entry === undefined || entry.gone) {
      return { ok: false, kind: "gone" };
    }
    if (!sameHolder(entry.holder, input.by)) {
      // Before "busy" and before the offset: neither is this caller's to be told.
      return { ok: false, kind: "holder" };
    }
    if (entry.writing) {
      return { ok: false, kind: "busy" };
    }
    if (input.offset !== entry.received) {
      return { ok: false, kind: "offset", received: entry.received };
    }

    entry.writing = true;
    let outcome: BlobAppendOutcome | undefined;
    let failure: { readonly cause: unknown } | undefined;
    try {
      outcome = await this.take(entry, input.source);
    } catch (cause) {
      // Kept rather than thrown yet: bytes that landed before a connection broke are still here,
      // and if they were the last ones the object is whole whatever became of the request.
      failure = { cause };
    }

    // The last byte is where a file is held to what was said of it. A digest is read out of a
    // hash once, which `verified` and the drop below between them see to.
    if (entry.received >= entry.length && !entry.gone && !entry.verified) {
      if (entry.hash.digest("hex") === entry.digest.toLowerCase()) {
        entry.verified = true;
      } else {
        // Every byte that was reserved, and not the file that was reserved. Dropped rather than
        // kept for somebody to collect: the receivers would refuse it at their own check, and the
        // project authorities would have filed it under an asset's name.
        outcome = { ok: false, kind: "digest" };
        await this.drop(entry.project, entry.transfer);
      }
    }
    entry.writing = false;
    entry.touchedAt = Date.now();
    this.wake(entry);
    // After every append that leaves the object whole, as it always was, and now only one that has
    // been checked: nobody is told an object is whole on the strength of its length.
    if (entry.verified && !entry.gone) {
      for (const listener of this.completed) {
        try {
          listener(entry.project, entry.transfer);
        } catch {
          // A listener's trouble is its own; the append landed either way.
        }
      }
    }
    if (failure !== undefined) {
      throw failure.cause;
    }
    return outcome ?? { ok: true, received: entry.received };
  }

  /** Write what a source sends at the end of an object's file, keeping its digest as it goes. */
  private async take(entry: BlobEntry, source: Readable): Promise<BlobAppendOutcome> {
    const handle = await open(entry.path, "r+");
    try {
      for await (const chunk of source) {
        const bytes = chunk as Buffer;
        if (entry.gone) {
          return { ok: false, kind: "gone" };
        }
        if (entry.received + bytes.length > entry.length) {
          // More than was reserved. Refused rather than kept: the reservation is what the quota
          // counted and what the receiver is waiting for, and a file longer than both is a
          // different file.
          return { ok: false, kind: "over" };
        }
        // Until every byte of the chunk is down, since a write may take fewer than it was given.
        // The digest is kept of what was sent, so what is on the disk has to be all of it.
        for (let written = 0; written < bytes.length; ) {
          const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, entry.received + written);
          if (bytesWritten === 0) {
            // Nothing taken and nothing thrown. Asking again would be asking for ever.
            throw new Error(`nothing more of ${entry.transfer} could be written`);
          }
          written += bytesWritten;
        }
        entry.hash.update(bytes);
        entry.received += bytes.length;
        entry.touchedAt = Date.now();
        // Woken per chunk rather than at the end: a reader that is parked here is a machine
        // watching this file arrive, and the whole reason it is parked is that it should see it
        // arriving rather than appearing.
        this.wake(entry);
      }
      return { ok: true, received: entry.received };
    } finally {
      await handle.close();
    }
  }

  /**
   * Read an object from an offset, going on as it is written.
   *
   * Yields what is already there, and then waits rather than ending - so a machine that starts
   * collecting a file while it is still being sent receives it as it lands. Ends when the object is
   * whole, when it is dropped, or when nothing has arrived for {@link BLOB_STALL_MS}; the caller
   * tells the difference from the object's own description, and the answer to all three is the
   * same - ask again from where you got to.
   */
  public async *read(project: string, transfer: string, from: number): AsyncGenerator<Buffer> {
    const entry = this.entries.get(keyOf(project, transfer));
    if (entry === undefined) {
      return;
    }
    let at = from;
    for (;;) {
      if (at < entry.received) {
        const until = entry.received;
        const stream = createReadStream(entry.path, { start: at, end: until - 1 });
        for await (const chunk of stream) {
          yield chunk as Buffer;
        }
        at = until;
        entry.touchedAt = Date.now();
        continue;
      }
      if (entry.gone || at >= entry.length) {
        return;
      }
      const woken = await this.park(entry);
      if (!woken) {
        return;
      }
    }
  }

  /**
   * Forget an object and delete its bytes.
   *
   * What cancelling an import reaches. Every machine in a room applies the deletion that cancels
   * one, so this is asked for by all of them and happens once - there is nothing to be right about
   * twice. Whose asking is acted on is the door's to decide (src/web/blobs.ts); this does what it
   * is told, which is also what the sweep and a failed digest need of it.
   */
  public async drop(project: string, transfer: string): Promise<boolean> {
    const key = keyOf(project, transfer);
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return false;
    }
    entry.gone = true;
    this.entries.delete(key);
    // From here its name is one that has been used. While it was here, being here said so.
    this.remember(entry.project, entry.transfer);
    this.wake(entry);
    await rm(entry.path, { force: true });
    return true;
  }

  /** Everything one project has reserved. What the quota is measured against. */
  public reservedFor(project: string): number {
    let total = 0;
    for (const entry of this.entries.values()) {
      if (folded(entry.project) === folded(project)) {
        total += entry.length;
      }
    }
    return total;
  }

  /** How many objects one project has here. What {@link BLOB_PROJECT_TRANSFERS} is measured against. */
  public heldFor(project: string): number {
    let total = 0;
    for (const entry of this.entries.values()) {
      if (folded(entry.project) === folded(project)) {
        total += 1;
      }
    }
    return total;
  }

  /**
   * Note that a project has used a name whose object has gone, forgetting the oldest such name when
   * there are more than are remembered.
   */
  private remember(project: string, transfer: string): void {
    const key = folded(project);
    const names = this.used.get(key) ?? new Set<string>();
    this.used.set(key, names);
    names.add(folded(transfer));
    if (names.size > this.limits.remembered) {
      // A set gives its entries back in the order they went in, so the first is the oldest.
      const oldest = names.values().next();
      if (oldest.done !== true) {
        names.delete(oldest.value);
      }
    }
  }

  /** How many objects are held. For a test that pins the sweep, and for diagnostics. */
  public get count(): number {
    return this.entries.size;
  }

  /**
   * Drop everything nobody has touched for {@link BLOB_KEEP_MS}.
   *
   * The backstop for the machine that was going to say it did not want this any more and then went
   * away. Deliberately not a lease that has to be renewed: a transfer is touched by being written
   * to and by being read from, so a slow one on a bad link renews itself simply by making progress.
   */
  public async sweep(now = Date.now()): Promise<number> {
    let dropped = 0;
    for (const entry of [...this.entries.values()]) {
      if (entry.writing || now - entry.touchedAt < BLOB_KEEP_MS) {
        continue;
      }
      await this.drop(entry.project, entry.transfer);
      dropped += 1;
    }
    if (dropped > 0) {
      await this.prune();
    }
    return dropped;
  }

  /** Remove project directories with nothing in them. Cosmetic, and cheap because it is rare. */
  private async prune(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(this.directory, name);
      try {
        const entries = await readdir(path);
        if (entries.length === 0) {
          await rm(path, { recursive: true, force: true });
        }
      } catch {
        // A directory that vanished under the sweep needed no sweeping.
      }
    }
  }

  /** Wake every parked reader. Called on every append and whenever an object ends. */
  private wake(entry: BlobEntry): void {
    const parked = entry.waiting;
    entry.waiting = [];
    for (const resume of parked) {
      resume();
    }
  }

  /** Park until there is more, or until the stall elapses. False when it elapsed. */
  private park(entry: BlobEntry): Promise<boolean> {
    return new Promise<boolean>((settle) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) {
          return;
        }
        done = true;
        settle(false);
      }, BLOB_STALL_MS);
      timer.unref();
      entry.waiting.push(() => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        settle(true);
      });
    });
  }
}

/** Whether a name may be a directory entry. Ids are minted by clients, so this is not decoration. */
export function isBlobName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !value.startsWith(".");
}

/**
 * One path segment for a name a client chose.
 *
 * ⚠ Names reach here from another machine. Anything that is not plainly a name is replaced with one
 * that is, rather than refused here - the refusal belongs at the edge, where there is a status code
 * to say it with, and this is the guard that holds even if that one is ever moved.
 */
function safeSegment(value: string): string {
  return isBlobName(value) ? value : randomUUID();
}

/**
 * A name as the hosts this runs on compare one.
 *
 * A name here is letters, digits, dots, hyphens and underscores (see {@link isBlobName}), so lower
 * case is the whole of it. Folded on every host and not only on the ones whose file system folds:
 * an object's name means one thing wherever this server happens to be running.
 */
function folded(name: string): string {
  return name.toLowerCase();
}

function keyOf(project: string, transfer: string): string {
  return `${folded(project)}\n${folded(transfer)}`;
}

function sameHolder(left: BlobHolder, right: BlobHolder): boolean {
  return left.account === right.account && left.instance === right.instance;
}

function describe(entry: BlobEntry): BlobDescription {
  return {
    length: entry.length,
    digest: entry.digest,
    received: entry.received,
    complete: entry.verified,
  };
}

/** What a directory listing says an object weighs, for a test that looks at the disk. */
export async function blobBytesOnDisk(root: string, project: string, transfer: string): Promise<number> {
  const path = join(resolve(root), DIRECTORY, folded(project), folded(transfer));
  try {
    return (await stat(path)).size;
  } catch {
    return -1;
  }
}
