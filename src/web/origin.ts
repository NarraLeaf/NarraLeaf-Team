/**
 * Whether a request that means to do something came from a page of this server.
 *
 * A browser sends `origin` on every request that can do harm, and it is the one
 * header a page on somebody else's site cannot forge. Both HTTP APIs served
 * here check it on the routes that change something or check a password, so it
 * lives beside neither of them.
 *
 * What it stops is not a stolen session — one of these APIs answers with a
 * bearer token rather than a cookie, so a page elsewhere gains nothing by
 * making the request. It is that any page a person visits can otherwise drive
 * their browser at this server's sign-in, and a password check is the most
 * expensive thing this server will do for whoever asks.
 */
import type { IncomingMessage } from "node:http";
import type { TLSSocket } from "node:tls";

/**
 * The scheme a page of this server has, for the connection a request arrived on.
 *
 * Read off the socket rather than off anything the request says. Over HTTP/2
 * the request's socket is a stand-in for the session's, and it passes this
 * property through to the real one, so one test serves both protocols and an
 * upgrade as well.
 *
 * In the clear is `http:`, and that is not a concession: the one listener that
 * serves pages without TLS is the development console on the loopback
 * (src/up.ts), whose pages really are `http://127.0.0.1:…`.
 */
function schemeOf(request: IncomingMessage): "https:" | "http:" {
  return (request.socket as Partial<TLSSocket>).encrypted === true ? "https:" : "http:";
}

/**
 * True when this request came from this server, or from something that is not a
 * browser at all.
 *
 * An absent `origin` is allowed: a browser sends one on every request that can
 * do harm, and a command-line client which sends none has whatever credential
 * it holds because somebody deliberately gave it one. A present one that names
 * another host is refused, which is the case the header exists for.
 *
 * So is one that names this host under another scheme. An origin is a scheme,
 * a host and a port, and `http://team.example:54080` is not this server
 * however alike it looks: nothing here serves a page in the clear on that
 * port (a plaintext request is answered with a redirect and nothing else), so
 * a page with that origin was put there by whoever sits between the browser
 * and this server. The session cookie is `SameSite=Lax`, which asks about the
 * site and not the scheme, so the browser sends it with that page's requests,
 * and comparing hosts alone let such a page act as whoever was signed in.
 */
export function originIsOurs(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin === undefined || origin === "null") {
    return origin === undefined;
  }
  // HTTP/2 names the host in `:authority` rather than in a `host` header, and a
  // browser speaks HTTP/2 on this port as readily as HTTP/1.1.
  const authority = request.headers[":authority"];
  const host = request.headers.host ?? (typeof authority === "string" ? authority : undefined);
  if (host === undefined) {
    return false;
  }
  try {
    const page = new URL(origin);
    return page.protocol === schemeOf(request) && page.host === host;
  } catch {
    return false;
  }
}

/**
 * Where a request came from, as the sign-in limiter keys on it.
 *
 * A socket with no address is a socket that has already gone; it is named
 * rather than left undefined so that every attempt is counted against
 * something.
 */
export function remoteAddressOf(request: IncomingMessage): string {
  return request.socket.remoteAddress ?? "an unknown address";
}

/**
 * True only when a browser said the request came from a page of this server.
 *
 * Stricter than {@link originIsOurs}: an absent `origin` is refused. Used where
 * the answer is a cookie or the credential is one — the console's sign-in and
 * sign-out, and a socket upgrade that is signed in by a cookie — because there
 * the only client is a browser, every browser sends the header on these
 * requests, and a request without one is not a page of this server.
 */
export function sameOrigin(request: IncomingMessage): boolean {
  return request.headers.origin !== undefined && originIsOurs(request);
}
