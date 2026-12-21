/**
 * Sending a file as the body of an answer.
 *
 * `createReadStream(path).pipe(response)` is two faults in one line. `pipe` does
 * not close the file when the response goes away, so every download a client
 * abandoned left a descriptor and a buffered chunk behind for good, and the
 * console's own assets are served this way to anybody who asks. And the stream
 * it makes has no `error` listener, so a file that disappeared between being
 * measured and being opened, or a process that had run out of descriptors, was
 * an `error` event nobody heard, which ends the process.
 */
import { createReadStream, type ReadStream } from "node:fs";
import { pipeline, type Writable } from "node:stream";

/**
 * Send a file into an answer whose headers are already written.
 *
 * Whichever side fails or leaves first, both are closed. A failure after the
 * headers cannot become a different answer, so the connection is cut short and
 * the client sees a body shorter than the length it was promised.
 */
export function sendFileBody(path: string, response: Writable, log?: (line: string) => void): ReadStream {
  const file = createReadStream(path);
  pipeline(file, response, (error) => {
    // A client that stopped listening is ordinary and says nothing about this server.
    if (error !== undefined && error !== null && (error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
      log?.(`a file could not be sent: ${error.message}`);
    }
  });
  return file;
}
