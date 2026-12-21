/**
 * Finishing with a socket this side has ended.
 *
 * `end` sends what was written and then waits for the peer to finish too. Every
 * place that refuses or closes a connection used to stop there, and nothing reads
 * such a socket afterwards, so a peer that never closed its own half kept the
 * descriptor for as long as it liked, and a server only has so many.
 */
import type { Duplex } from "node:stream";

/** How long a socket this side has finished with may stay open waiting for the peer to close. */
export const LINGER_MS = 5_000;

/**
 * Close a socket this side has ended, whether or not the peer ever closes its half.
 *
 * The answer already written is given a moment to arrive first: destroying at
 * once could turn it into a reset the client never reads.
 */
export function destroySoon(socket: Duplex, lingerMs: number = LINGER_MS): void {
  if (socket.destroyed) {
    return;
  }
  const timer = setTimeout(() => socket.destroy(), lingerMs);
  // Not a reason to keep the process alive once its listeners are closed.
  timer.unref?.();
  socket.once("close", () => clearTimeout(timer));
}
