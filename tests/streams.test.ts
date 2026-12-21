/**
 * A file sent as an answer is let go of when the answer ends, however it ends.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";

import { describe, expect, it } from "vitest";

import { sendFileBody } from "../src/web/streams.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-streams-");

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A destination that takes one chunk and then never asks for more, like a client that stopped reading. */
function stalled(): Writable {
  return new Writable({
    highWaterMark: 1,
    write() {
      // The callback is never called: this write never completes.
    },
  });
}

describe("sending a file as an answer", () => {
  it("closes the file when the client goes away part way through", async () => {
    const path = join(await temporaryRoot(), "large.bin");
    await writeFile(path, Buffer.alloc(1024 * 1024, 7));
    const destination = stalled();
    const file = sendFileBody(path, destination);
    await pause(100);
    expect(file.destroyed).toBe(false);

    destination.destroy();
    await pause(100);
    expect(file.destroyed).toBe(true);
  });

  it("reports a file that has gone instead of raising an event nobody hears", async () => {
    const lines: string[] = [];
    const destination = stalled();
    sendFileBody(join(await temporaryRoot(), "gone.bin"), destination, (line) => lines.push(line));
    await pause(150);
    expect(destination.destroyed).toBe(true);
    expect(lines.join("\n")).toContain("could not be sent");
  });

  it("sends the whole file when nothing goes wrong", async () => {
    const path = join(await temporaryRoot(), "whole.bin");
    const body = Buffer.alloc(300_000, 3);
    await writeFile(path, body);
    const chunks: Buffer[] = [];
    const destination = new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        done();
      },
    });
    const finished = new Promise<void>((resolve) => destination.once("finish", () => resolve()));
    sendFileBody(path, destination);
    await finished;
    expect(Buffer.concat(chunks).equals(body)).toBe(true);
  });
});
