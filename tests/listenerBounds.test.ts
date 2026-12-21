/**
 * The listener's bounds on time and count.
 *
 * Everything here happens before anybody has signed in, which is why it has to be bounded by the
 * listener and not by a method: a connection that says nothing, one that never closes, a call left
 * half way, and simply too many of them.
 */
import { connect as connectHttp2 } from "node:http2";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";

import { afterEach, describe, expect, it } from "vitest";

import { encodeFrame } from "../src/grpc/framing.js";
import { GrpcServer, MAXIMUM_REQUEST_BYTES, type GrpcServerOptions } from "../src/grpc/server.js";
import { ensureCertificates } from "../src/tls/authority.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-bounds-");
const running: GrpcServer[] = [];
const opened: (Socket | TLSSocket)[] = [];

afterEach(async () => {
  for (const socket of opened.splice(0)) {
    socket.destroy();
  }
  for (const server of running.splice(0)) {
    await server.close();
  }
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves with how long the socket stayed open, or "still open" once the wait is over. */
function closedWithin(socket: Socket | TLSSocket, ms: number): Promise<number | "still open"> {
  const started = Date.now();
  return new Promise((resolve) => {
    const waited = setTimeout(() => resolve("still open"), ms);
    socket.once("close", () => {
      clearTimeout(waited);
      resolve(Date.now() - started);
    });
  });
}

async function serveTls(
  options: Partial<GrpcServerOptions>,
): Promise<{ server: GrpcServer; ca: string }> {
  const certificates = await ensureCertificates(await temporaryRoot(), { hostnames: [] });
  const server = await GrpcServer.start({
    port: 0,
    tls: { cert: certificates.leafCertPem, key: certificates.leafKeyPem },
    methods: {},
    ...options,
  });
  running.push(server);
  return { server, ca: certificates.authority.pem };
}

function tcp(port: number, allowHalfOpen = false): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ port, host: "127.0.0.1", allowHalfOpen });
    opened.push(socket);
    socket.on("error", () => undefined);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

function tls(port: number, ca: string): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = connectTls({ port, host: "127.0.0.1", ca, servername: "localhost", ALPNProtocols: ["http/1.1"] });
    opened.push(socket);
    socket.on("error", () => undefined);
    socket.once("secureConnect", () => resolve(socket));
    socket.once("error", reject);
  });
}

describe("the listener's bounds", () => {
  it("closes a connection that never sends its first byte", async () => {
    const { server } = await serveTls({ limits: { firstByteMs: 150 } });
    const socket = await tcp(server.port);
    expect(await closedWithin(socket, 3000)).not.toBe("still open");
  });

  it("closes a plaintext connection it has answered, whether or not the client closes", async () => {
    const { server } = await serveTls({ limits: { lingerMs: 150 } });
    const socket = await tcp(server.port, true);
    let answer = "";
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");
    });
    socket.write("GET /console/ HTTP/1.1\r\nhost: team.example:54080\r\n\r\n");
    // Half open on purpose: this client never ends its side, and goes on sending. While the server
    // still holds the connection those writes succeed; once it has let go they are reset.
    const talking = setInterval(() => {
      if (!socket.destroyed) {
        socket.write("x");
      }
    }, 50);
    const took = await closedWithin(socket, 3000);
    clearInterval(talking);
    expect(took).not.toBe("still open");
    expect(answer.split("\r\n")[0]).toBe("HTTP/1.1 307 Temporary Redirect");
  });

  it("gives a plaintext request a deadline that sending slowly does not move", async () => {
    const { server } = await serveTls({ limits: { plaintextHeadMs: 300 } });
    const socket = await tcp(server.port);
    const dribble = setInterval(() => {
      if (!socket.destroyed) {
        socket.write("G");
      }
    }, 40);
    const took = await closedWithin(socket, 3000);
    clearInterval(dribble);
    expect(took).not.toBe("still open");
  });

  it("closes an HTTP/1.1 connection that finished its handshake and asked for nothing", async () => {
    const { server, ca } = await serveTls({
      limits: { idleMs: 200 },
      http1: (_request, response) => {
        response.writeHead(204).end();
      },
    });
    const socket = await tls(server.port, ca);
    expect(await closedWithin(socket, 3000)).not.toBe("still open");
  });

  it("closes a kept-alive connection once it has been idle, and not while a request is being answered", async () => {
    const { server, ca } = await serveTls({
      limits: { idleMs: 200 },
      http1: (_request, response) => {
        // Longer than the idle allowance: an answer that takes its time is not idleness.
        setTimeout(() => {
          response.writeHead(200, { "content-length": "2" });
          response.end("ok");
        }, 600);
      },
    });
    const socket = await tls(server.port, ca);
    let answer = "";
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");
    });
    const closed = closedWithin(socket, 4000);
    socket.write("GET / HTTP/1.1\r\nhost: x\r\n\r\n");
    const took = await closed;
    expect(answer.split("\r\n")[0]).toBe("HTTP/1.1 200 OK");
    expect(took).not.toBe("still open");
    expect(took as number).toBeGreaterThanOrEqual(600);
  });

  it("holds no more connections than its limit, and keeps the ones it has", async () => {
    const { server, ca } = await serveTls({
      limits: { maximumConnections: 2 },
      http1: (_request, response) => {
        response.writeHead(200, { "content-length": "2" });
        response.end("ok");
      },
    });
    const first = await tls(server.port, ca);
    const second = await tls(server.port, ca);
    const third = connectTcp({ port: server.port, host: "127.0.0.1" });
    opened.push(third);
    third.on("error", () => undefined);
    expect(await closedWithin(third, 3000)).not.toBe("still open");

    let answer = "";
    first.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");
    });
    first.write("GET / HTTP/1.1\r\nhost: x\r\n\r\n");
    await pause(300);
    expect(answer.split("\r\n")[0]).toBe("HTTP/1.1 200 OK");
    expect(second.destroyed).toBe(false);
  });

  it("tells an HTTP/2 client how many streams it may have open", async () => {
    const server = await GrpcServer.start({ port: 0, methods: {} });
    running.push(server);
    const session = connectHttp2(`http://127.0.0.1:${server.port}`);
    session.on("error", () => undefined);
    await new Promise<void>((resolve) => session.once("remoteSettings", () => resolve()));
    expect(session.remoteSettings.maxConcurrentStreams).toBe(100);
    session.destroy();
  });

  it("refuses a request message larger than any call to it carries, on the prefix alone", async () => {
    let reached = 0;
    const server = await GrpcServer.start({
      port: 0,
      methods: {
        "/test.Service/Call": () => {
          reached += 1;
          return Buffer.alloc(0);
        },
      },
    });
    running.push(server);
    const session = connectHttp2(`http://127.0.0.1:${server.port}`);
    session.on("error", () => undefined);
    const call = (body: Buffer): Promise<string | undefined> =>
      new Promise((resolve) => {
        const stream = session.request({ ":method": "POST", ":path": "/test.Service/Call", "content-type": "application/grpc" });
        let status: string | undefined;
        stream.on("error", () => undefined);
        stream.on("response", (headers) => {
          if (headers["grpc-status"] !== undefined) status = String(headers["grpc-status"]);
        });
        stream.on("trailers", (trailers) => {
          status = String(trailers["grpc-status"]);
        });
        stream.on("data", () => undefined);
        stream.on("close", () => resolve(status));
        stream.end(body);
      });

    const prefix = Buffer.alloc(5);
    prefix.writeUInt32BE(MAXIMUM_REQUEST_BYTES + 1, 1);
    // RESOURCE_EXHAUSTED, said after five bytes: nothing of the body was waited for.
    expect(await call(prefix)).toBe("8");
    expect(await call(encodeFrame(Buffer.alloc(1024)))).toBe("0");
    expect(reached).toBe(1);
    session.destroy();
  });

  it("cancels a call that stops half way through its message", async () => {
    const server = await GrpcServer.start({
      port: 0,
      limits: { callIdleMs: 200 },
      methods: { "/test.Service/Call": () => Buffer.alloc(0) },
    });
    running.push(server);
    const session = connectHttp2(`http://127.0.0.1:${server.port}`);
    session.on("error", () => undefined);
    const stream = session.request({ ":method": "POST", ":path": "/test.Service/Call", "content-type": "application/grpc" });
    stream.on("error", () => undefined);
    stream.write(Buffer.from([0, 0, 0]));
    const closed = await new Promise<"closed" | "still open">((resolve) => {
      const waited = setTimeout(() => resolve("still open"), 3000);
      stream.once("close", () => {
        clearTimeout(waited);
        resolve("closed");
      });
    });
    expect(closed).toBe("closed");
    session.destroy();
  });
});
