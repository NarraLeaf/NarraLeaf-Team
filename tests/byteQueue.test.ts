/**
 * The buffer both framings read from: what goes in comes out, in order, however it was cut up.
 */
import { describe, expect, it } from "vitest";

import { ByteQueue } from "../src/byteQueue.js";

describe("ByteQueue", () => {
  it("hands back what was appended, in order, whatever the chunking and however it is read", () => {
    // A fixed sequence rather than a random one, so a failure is the same failure every run.
    let seed = 12345;
    const next = (limit: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % limit;
    };
    const source = Buffer.alloc(200_000);
    for (let index = 0; index < source.length; index += 1) {
      source[index] = next(256);
    }

    const queue = new ByteQueue();
    const read: Buffer[] = [];
    let sent = 0;
    while (sent < source.length) {
      const size = Math.min(source.length - sent, 1 + next(next(8) === 0 ? 9000 : 40));
      queue.append(source.subarray(sent, sent + size));
      sent += size;
      // Read some of what is held, or none, so the front moves at a different pace from the back.
      const take = next(3) === 0 ? 0 : next(queue.length + 1);
      read.push(Buffer.from(queue.view().subarray(0, take)));
      queue.consume(take);
    }
    read.push(Buffer.from(queue.view()));
    queue.consume(queue.length);

    expect(queue.length).toBe(0);
    expect(Buffer.concat(read).equals(source)).toBe(true);
  });

  it("holds nothing after it is cleared", () => {
    const queue = new ByteQueue();
    queue.append(Buffer.from("held"));
    queue.clear();
    expect(queue.length).toBe(0);
    expect(queue.view().length).toBe(0);
  });
});
