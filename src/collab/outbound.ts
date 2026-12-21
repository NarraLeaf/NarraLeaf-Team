/**
 * The one way this server sends a request to an address somebody else chose: a
 * webhook, a personal notification hook, a browser's push service.
 *
 * It exists because of what the platform's `fetch` does with a name. The address
 * a webhook posts to is checked first, by looking the name up and refusing one
 * that points inside (./webhooks.ts). `fetch` then looks the same name up again
 * to connect, and nothing makes the second answer the first: a name whose
 * records change between the two, which costs its owner nothing to arrange, was
 * checked at a public address and connected to at 127.0.0.1 or a cloud's
 * metadata address. So the connection here is made to the addresses that were
 * checked and to nothing else. The name is still what the far end is asked for
 * (`Host`, and the certificate's name over TLS); only where the socket goes is
 * fixed.
 *
 * The rest is what the callers already relied on, kept: one request, no
 * redirect followed (a redirect is an answer, and following one would be a
 * second address nobody checked), nothing of the answer read but its status,
 * and the caller's signal as the only clock.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

export interface OutboundInit {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | Buffer;
  /** Always "manual": said by the callers so that it reads at the call, and held here by never following one. */
  readonly redirect: "manual";
  readonly signal: AbortSignal;
  /**
   * The addresses the host was checked at. Given, the connection is made to one
   * of these whatever the name answers now. Absent where nothing was checked:
   * an operator who allows addresses inside (`webhooks.allow_private`), or a
   * host written as an address, which is connected to as written.
   */
  readonly addresses?: readonly string[];
}

/** What a request that ran out of time is rejected with, named as the platform's own is. */
class OutboundTimeout extends Error {
  constructor() {
    super("no answer in time");
    this.name = "TimeoutError";
  }
}

/** Send one request and answer its status. Rejects when nothing answered. */
export function postOutbound(url: string, init: OutboundInit): Promise<{ status: number }> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return Promise.reject(new Error("that is not an address"));
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return Promise.reject(new Error("only http and https addresses are posted to"));
  }

  const pinned = (init.addresses ?? []).map((address) => ({ address, family: isIP(address) })).filter((entry) => entry.family !== 0);
  const first = pinned[0];
  const lookup: LookupFunction | undefined =
    first === undefined
      ? undefined
      : (_hostname, options, callback) => {
          if (options.all === true) {
            callback(null, pinned);
          } else {
            callback(null, first.address, first.family);
          }
        };

  return new Promise((resolve, reject) => {
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(
      target,
      {
        method: init.method,
        headers: { ...init.headers, "content-length": String(Buffer.byteLength(init.body)) },
        // A connection of its own, closed with the answer: a pooled one would be
        // reused for the next request to the same name, and that request's
        // addresses are its own to have checked.
        agent: false,
        signal: init.signal,
        ...(lookup === undefined ? {} : { lookup }),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        // The status is the whole of what is wanted. Whatever body the far end
        // sends is its to choose the size of, so none of it is read.
        response.destroy();
        resolve({ status });
      },
    );
    request.on("error", (error: Error) => {
      reject(init.signal.aborted ? new OutboundTimeout() : error);
    });
    request.end(init.body);
  });
}
