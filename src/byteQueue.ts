/**
 * Bytes that arrive in pieces, held until enough of them are here.
 *
 * Both framings this server reads (a gRPC message inside an HTTP/2 stream, a
 * WebSocket frame inside a socket) wait for a whole unit before acting, and both
 * used to hold what had arrived by joining it to the next chunk with
 * `Buffer.concat`. That copies everything held each time anything arrives, so a
 * peer that sent a large unit one byte at a time made the server copy the square
 * of its size: sixty-five thousand one-byte chunks towards a four-mebibyte
 * message held the event loop for most of a minute, before any credential had
 * been looked at. Here a chunk is copied once, into room that doubles when it
 * runs out, so the work is in proportion to what was sent.
 *
 * It bounds nothing itself. Whoever reads a unit out of it decides how large one
 * may be, and refuses on the unit's header before waiting for its body; that is
 * what keeps the room this takes to one unit and a chunk.
 */

/** Above this, room that has emptied is given back rather than kept for the next unit. */
const KEEP_BYTES = 64 * 1024;

/** The least room taken at once, so a first small chunk does not start a run of tiny growths. */
const FIRST_BYTES = 1024;

export class ByteQueue {
  #room: Buffer = Buffer.alloc(0);
  #start = 0;
  #end = 0;

  /** How many bytes are held. */
  get length(): number {
    return this.#end - this.#start;
  }

  /** Take one chunk in. */
  append(chunk: Uint8Array): void {
    const held = this.length;
    if (this.#end + chunk.byteLength > this.#room.length) {
      const needed = held + chunk.byteLength;
      if (needed <= this.#room.length) {
        // What was read off the front left enough room: move the rest down.
        this.#room.copyWithin(0, this.#start, this.#end);
      } else {
        const grown = Buffer.allocUnsafe(Math.max(needed, this.#room.length * 2, FIRST_BYTES));
        this.#room.copy(grown, 0, this.#start, this.#end);
        this.#room = grown;
      }
      this.#start = 0;
      this.#end = held;
    }
    this.#room.set(chunk, this.#end);
    this.#end += chunk.byteLength;
  }

  /**
   * What is held, without copying it.
   *
   * Good until the next `append` or `consume`, which may move or reuse the
   * bytes under it. Anything kept for longer has to be copied out.
   */
  view(): Buffer {
    return this.#room.subarray(this.#start, this.#end);
  }

  /** Drop this many bytes off the front. */
  consume(count: number): void {
    this.#start = Math.min(this.#start + count, this.#end);
    if (this.#start === this.#end) {
      this.#start = 0;
      this.#end = 0;
      if (this.#room.length > KEEP_BYTES) {
        this.#room = Buffer.alloc(0);
      }
    }
  }

  /** Drop everything, and the room with it. */
  clear(): void {
    this.#room = Buffer.alloc(0);
    this.#start = 0;
    this.#end = 0;
  }
}
