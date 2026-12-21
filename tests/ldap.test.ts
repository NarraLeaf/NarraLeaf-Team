/**
 * The directory sign-in, against a directory that speaks just enough LDAP.
 *
 * What is held here is where the password travels. A simple bind carries it as it was typed, so
 * the only thing between it and whoever can watch the network is the connection it is sent on.
 */
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";

import { afterEach, describe, expect, it } from "vitest";

import { bindRequest, ldapBind, startTlsRequest } from "../src/identity/ldap.js";
import { ensureCertificates } from "../src/tls/authority.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-ldap-");
const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
});

const PASSWORD = "a password nobody guesses";
const DN = "uid=bob,ou=people,dc=example,dc=com";

/** An LDAPMessage answering with one result code: `tag` is the response's own. */
function result(id: number, tag: number, code: number): Buffer {
  const op = Buffer.from([tag, 0x07, 0x0a, 0x01, code, 0x04, 0x00, 0x04, 0x00]);
  return Buffer.concat([Buffer.from([0x30, op.length + 3, 0x02, 0x01, id]), op]);
}

const BIND_RESPONSE = 0x61;
const EXTENDED_RESPONSE = 0x78;

interface Directory {
  readonly url: string;
  readonly ca: string;
  /** Every byte that arrived outside TLS. */
  readonly clear: () => Buffer;
  /** Every byte that arrived inside it. */
  readonly sealed: () => Buffer;
}

/**
 * A directory on a local port.
 *
 * `startTls` is what it says to the request: "yes" upgrades the connection, "no" answers
 * `protocolError` as a directory with no certificate does, and "trailing" says yes with more bytes
 * behind the answer, which is what somebody in the path writes to have them read as the directory's.
 */
async function directory(options: { startTls: "yes" | "no" | "trailing" }): Promise<Directory> {
  const certificates = await ensureCertificates(await temporaryRoot(), { hostnames: [] });
  const context = createSecureContext({ cert: certificates.leafCertPem, key: certificates.leafKeyPem });
  const clear: Buffer[] = [];
  const sealed: Buffer[] = [];
  const open = new Set<Socket>();

  const answerBinds = (socket: Socket, into: Buffer[]): void => {
    socket.on("data", (chunk: Buffer) => {
      into.push(chunk);
      if (chunk.includes(Buffer.from([0x60]))) {
        socket.write(result(chunk[4] as number, BIND_RESPONSE, chunk.includes(PASSWORD) ? 0 : 49));
      }
    });
  };

  const server = createServer((socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => undefined);
    socket.once("data", (first: Buffer) => {
      clear.push(first);
      if (!first.equals(startTlsRequest())) {
        // No StartTLS: whatever came is a bind in the clear, and this directory takes it.
        if (first.includes(Buffer.from([0x60]))) {
          socket.write(result(first[4] as number, BIND_RESPONSE, first.includes(PASSWORD) ? 0 : 49));
        }
        answerBinds(socket, clear);
        return;
      }
      if (options.startTls === "no") {
        socket.write(result(1, EXTENDED_RESPONSE, 2));
        answerBinds(socket, clear);
        return;
      }
      if (options.startTls === "trailing") {
        socket.write(Buffer.concat([result(1, EXTENDED_RESPONSE, 0), result(2, BIND_RESPONSE, 0)]));
        answerBinds(socket, clear);
        return;
      }
      socket.write(result(1, EXTENDED_RESPONSE, 0), () => {
        const secure = new TLSSocket(socket, { isServer: true, secureContext: context });
        secure.on("error", () => undefined);
        answerBinds(secure, sealed);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const closing = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    for (const socket of open) socket.destroy();
    return closing(callback);
  }) as Server["close"];

  return {
    url: `ldap://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ca: certificates.authority.pem,
    clear: () => Buffer.concat(clear),
    sealed: () => Buffer.concat(sealed),
  };
}

describe("a directory sign-in over ldap://", () => {
  it("asks for encryption first, and sends the password only inside it", async () => {
    const far = await directory({ startTls: "yes" });
    await expect(ldapBind(far.url, DN, PASSWORD, { ca: far.ca })).resolves.toBe(true);
    expect(far.clear().includes(PASSWORD)).toBe(false);
    expect(far.clear().equals(startTlsRequest())).toBe(true);
    expect(far.sealed().includes(PASSWORD)).toBe(true);
  });

  it("answers no for a wrong password, having asked the directory inside the encryption", async () => {
    const far = await directory({ startTls: "yes" });
    await expect(ldapBind(far.url, DN, "not the password", { ca: far.ca })).resolves.toBe(false);
    expect(far.sealed().includes("not the password")).toBe(true);
  });

  it("sends no password to a directory that will not encrypt, and says why", async () => {
    const far = await directory({ startTls: "no" });
    const said: string[] = [];
    await expect(ldapBind(far.url, DN, PASSWORD, { ca: far.ca, refused: (why) => said.push(why) })).resolves.toBe(false);
    expect(far.clear().includes(PASSWORD)).toBe(false);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/StartTLS/);
  });

  it("sends no password to a directory whose certificate it cannot check", async () => {
    const far = await directory({ startTls: "yes" });
    const said: string[] = [];
    // No authority given: the directory's certificate is one this machine has no reason to believe.
    await expect(ldapBind(far.url, DN, PASSWORD, { refused: (why) => said.push(why) })).resolves.toBe(false);
    expect(far.clear().includes(PASSWORD)).toBe(false);
    expect(far.sealed().includes(PASSWORD)).toBe(false);
    expect(said[0]).toMatch(/certificate/);
  });

  it("stops when anything follows the directory's yes in the clear", async () => {
    const far = await directory({ startTls: "trailing" });
    const said: string[] = [];
    await expect(ldapBind(far.url, DN, PASSWORD, { ca: far.ca, refused: (why) => said.push(why) })).resolves.toBe(false);
    expect(far.clear().includes(PASSWORD)).toBe(false);
    expect(said).toHaveLength(1);
  });

  it("binds in the clear only where the operator said the directory may be spoken to that way", async () => {
    const far = await directory({ startTls: "no" });
    await expect(ldapBind(far.url, DN, PASSWORD, { plaintext: true })).resolves.toBe(true);
    expect(far.clear().equals(bindRequest(DN, PASSWORD))).toBe(true);
  });

  it("still refuses an empty password before anything is sent", async () => {
    const far = await directory({ startTls: "yes" });
    await expect(ldapBind(far.url, DN, "", { ca: far.ca })).resolves.toBe(false);
    expect(far.clear()).toHaveLength(0);
  });
});
