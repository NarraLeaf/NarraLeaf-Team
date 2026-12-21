/**
 * Checking a password against a directory: an LDAP simple bind and nothing more.
 *
 * The server binds as the person, with the DN `sso.ldap_bind_dn` makes from the
 * username they typed (`{username}` is replaced), and the directory's yes or no
 * is the answer. There is no search and no service account, so there is no
 * stored directory password and no query language to get wrong.
 *
 * The protocol is a handful of messages, so it is written out here in BER by
 * hand rather than taken from a library: a request to encrypt and its answer,
 * a bind request, its response, an unbind.
 *
 * A simple bind carries the password as it was typed, so what it travels over
 * is the whole of its protection. `ldaps://` is encrypted from the first byte.
 * `ldap://` is not, and used to be bound over as it stood, which put every
 * directory password on the network in the clear. It now asks the directory to
 * encrypt first (StartTLS) and sends nothing if the answer is no, the same line
 * the mail relay is held to. An operator whose directory cannot encrypt, on a
 * network they trust, says so with `sso.ldap_plaintext`.
 */
import { connect as connectTcp, isIP, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";

const LDAP_TIMEOUT_MS = 8000;

function berLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  if (length < 0x100) return Buffer.from([0x81, length]);
  return Buffer.from([0x82, (length >> 8) & 0xff, length & 0xff]);
}

function ber(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), berLength(content.length), content]);
}

/** The bind request, as a whole LDAPMessage. */
export function bindRequest(dn: string, password: string, id = 1): Buffer {
  const op = ber(
    0x60,
    Buffer.concat([
      ber(0x02, Buffer.from([3])),
      ber(0x04, Buffer.from(dn, "utf-8")),
      ber(0x80, Buffer.from(password, "utf-8")),
    ]),
  );
  return ber(0x30, Buffer.concat([ber(0x02, Buffer.from([id])), op]));
}

/** RFC 4511 §4.14: the extended operation that turns the connection into a TLS one. */
const START_TLS_OID = "1.3.6.1.4.1.1466.20037";

/** The request to encrypt, as a whole LDAPMessage with id 1. */
export function startTlsRequest(): Buffer {
  const op = ber(0x77, ber(0x80, Buffer.from(START_TLS_OID, "ascii")));
  return ber(0x30, Buffer.concat([ber(0x02, Buffer.from([1])), op]));
}

const UNBIND = Buffer.from([0x30, 0x05, 0x02, 0x01, 0x03, 0x42, 0x00]);

const BIND_RESPONSE = 0x61;
const EXTENDED_RESPONSE = 0x78;

interface Tlv {
  readonly tag: number;
  readonly content: Buffer;
  readonly end: number;
}

function readTlv(buffer: Buffer, at: number): Tlv | undefined {
  if (at + 2 > buffer.length) return undefined;
  const tag = buffer[at] as number;
  let length = buffer[at + 1] as number;
  let start = at + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || start + count > buffer.length) return undefined;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + (buffer[start + i] as number);
    start += count;
  }
  if (start + length > buffer.length) return undefined;
  return { tag, content: buffer.subarray(start, start + length), end: start + length };
}

interface LdapResult {
  /** The result code, or -1 for bytes that are not the response asked about. */
  readonly code: number;
  /** Where the message ended, so that whatever follows it can be seen. */
  readonly end: number;
}

/** The result of the response with this tag, or undefined while more bytes are needed. */
function resultOf(buffer: Buffer, tag: number): LdapResult | undefined {
  const message = readTlv(buffer, 0);
  if (message === undefined) return undefined;
  const unreadable = { code: -1, end: message.end };
  if (message.tag !== 0x30) return unreadable;
  const id = readTlv(message.content, 0);
  if (id === undefined || id.tag !== 0x02) return unreadable;
  const op = readTlv(message.content, id.end);
  if (op === undefined || op.tag !== tag) return unreadable;
  const code = readTlv(op.content, 0);
  if (code === undefined || code.tag !== 0x0a || code.content.length !== 1) return unreadable;
  return { code: code.content[0] as number, end: message.end };
}

/**
 * The result code of a bind response, or undefined while more bytes are needed,
 * or -1 for bytes that are not a bind response.
 */
export function bindResult(buffer: Buffer): number | undefined {
  return resultOf(buffer, BIND_RESPONSE)?.code;
}

/** Escape what RFC 4514 says may not appear bare in a DN value. */
export function escapeDnValue(value: string): string {
  return value
    .replace(/[\\,+"<>;=]/g, (char) => `\\${char}`)
    .replace(/^[ #]/, (char) => `\\${char}`)
    .replace(/ $/, "\\ ");
}

export function bindDnFor(template: string, username: string): string {
  return template.replaceAll("{username}", escapeDnValue(username));
}

export interface LdapOptions {
  /**
   * Bind over `ldap://` without asking for encryption. The password then crosses
   * the network as it was typed, so it is the operator's to say
   * (`sso.ldap_plaintext`), and off unless they have.
   */
  readonly plaintext?: boolean;
  /** Told why, once, when the directory was not given the password at all. */
  readonly refused?: (why: string) => void;
  /** For tests against a directory with a certificate of its own making. */
  readonly ca?: string | Buffer;
}

/** Longest answer read from a directory: a result is tens of bytes. */
const MAXIMUM_ANSWER_BYTES = 65536;

/**
 * Whether the directory at this address accepts this DN and password.
 *
 * An empty password is refused before anything is sent: to LDAP a simple bind
 * with no password is an anonymous bind, which most directories accept, and
 * would make every name a valid sign-in.
 *
 * The password is sent on an encrypted connection or not at all, unless
 * `plaintext` says otherwise: see the head of this file.
 */
export function ldapBind(url: string, dn: string, password: string, options: LdapOptions = {}): Promise<boolean> {
  if (password === "" || dn === "") {
    return Promise.resolve(false);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Promise.resolve(false);
  }
  const secure = parsed.protocol === "ldaps:";
  if (!secure && parsed.protocol !== "ldap:") {
    return Promise.resolve(false);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port === "" ? (secure ? 636 : 389) : Number(parsed.port);
  const upgrade = !secure && options.plaintext !== true;
  const tlsOptions = {
    host,
    ...(isIP(host) === 0 ? { servername: host } : {}),
    ...(options.ca === undefined ? {} : { ca: options.ca }),
  };

  return new Promise((resolve) => {
    let settled = false;
    let received = Buffer.alloc(0);
    let socket: Socket = secure ? connectTls({ ...tlsOptions, port }) : connectTcp({ host, port });
    const finish = (ok: boolean, why?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (why !== undefined) options.refused?.(why);
      try {
        socket.end(UNBIND);
      } catch {
        socket.destroy();
      }
      resolve(ok);
    };
    const timer = setTimeout(() => {
      finish(false);
      socket.destroy();
    }, LDAP_TIMEOUT_MS);

    /** Read one answer off the connection as it stands, then hand it on. */
    const answer = (from: Socket, tag: number, then: (result: LdapResult) => void): void => {
      received = Buffer.alloc(0);
      const onData = (chunk: Buffer): void => {
        received = Buffer.concat([received, chunk]);
        if (received.length > MAXIMUM_ANSWER_BYTES) {
          finish(false);
          return;
        }
        const result = resultOf(received, tag);
        if (result !== undefined) {
          from.off("data", onData);
          then(result);
        }
      };
      from.on("data", onData);
    };
    const watch = (each: Socket): void => {
      each.on("error", () => {
        finish(false);
      });
      each.on("close", () => {
        finish(false);
      });
    };
    const bind = (id: number): void => {
      answer(socket, BIND_RESPONSE, (result) => finish(result.code === 0));
      socket.write(bindRequest(dn, password, id));
    };

    watch(socket);
    if (!upgrade) {
      socket.once(secure ? "secureConnect" : "connect", () => bind(1));
      return;
    }

    const plain = socket;
    plain.once("connect", () => {
      answer(plain, EXTENDED_RESPONSE, (result) => {
        if (result.code !== 0) {
          finish(
            false,
            `the directory at ${host}:${port} did not agree to StartTLS, so no password was sent to it. ` +
              "Use an ldaps:// address, turn StartTLS on at the directory, or set sso.ldap_plaintext to on " +
              "if this network may carry passwords as they are typed",
          );
          return;
        }
        // Nothing may follow the directory's yes outside the encryption. Bytes that do were put
        // there by somebody in the path, to be read as the directory's first words inside it.
        if (received.length > result.end) {
          finish(false, `the directory at ${host}:${port} answered StartTLS with more behind the answer, so no password was sent to it`);
          return;
        }
        const sealed = connectTls({ ...tlsOptions, socket: plain });
        sealed.once("error", (error: Error) => {
          finish(false, `the directory's certificate at ${host}:${port}: ${error.message}. No password was sent to it`);
        });
        sealed.once("secureConnect", () => {
          socket = sealed;
          watch(sealed);
          bind(2);
        });
      });
      plain.write(startTlsRequest());
    });
  });
}
