/**
 * A fault in one request, upgrade or call ends that one, not the process.
 *
 * This program has no last-resort handler for an uncaught exception, on purpose: a process that
 * carries on after one is in a state nobody reasoned about. The other half of that decision is
 * that the listener's own callbacks must not let one out, because everything a stranger sends
 * arrives through them. Each case here used to reach the top of the event loop.
 */
import { createServer as createHttpServer } from "node:http";
import { connect as connectHttp2, constants as http2 } from "node:http2";
import { connect as connectTcp, type AddressInfo } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";

import { afterEach, describe, expect, it } from "vitest";

import { GrpcServer, guardedUpgrades, type GrpcServerOptions } from "../src/grpc/server.js";
import { refuseUpgrade } from "../src/team/websocket.js";
import { ensureCertificates } from "../src/tls/authority.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-faults-");
const running: GrpcServer[] = [];

afterEach(async () => {
  for (const server of running.splice(0)) {
    await server.close();
  }
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function serve(
  options: Pick<GrpcServerOptions, "http1" | "upgrade" | "methods">,
): Promise<{ server: GrpcServer; ca: string; errors: Error[] }> {
  const certificates = await ensureCertificates(await temporaryRoot(), { hostnames: [] });
  const errors: Error[] = [];
  const server = await GrpcServer.start({
    port: 0,
    tls: { cert: certificates.leafCertPem, key: certificates.leafKeyPem },
    onError: (error) => errors.push(error),
    ...options,
  });
  running.push(server);
  return { server, ca: certificates.authority.pem, errors };
}

async function open(port: number, ca: string): Promise<TLSSocket> {
  const socket = connectTls({ port, host: "127.0.0.1", ca, servername: "localhost", ALPNProtocols: ["http/1.1"] });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", () => resolve());
    socket.once("error", reject);
  });
  return socket;
}

/** Everything one connection answers, until it closes or goes quiet. */
function answerOf(socket: TLSSocket, text: string): Promise<string> {
  return new Promise((resolve) => {
    let answer = "";
    const quiet = setTimeout(() => resolve(answer), 1500);
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");
    });
    socket.on("close", () => {
      clearTimeout(quiet);
      resolve(answer);
    });
    socket.on("error", () => undefined);
    socket.write(text);
  });
}

describe("a fault inside the listener's callbacks", () => {
  it("answers 500 when a request handler throws, and goes on serving", async () => {
    let calls = 0;
    const { server, ca, errors } = await serve({
      methods: {},
      http1: (_request, response) => {
        calls += 1;
        if (calls === 1) {
          throw new Error("the handler broke");
        }
        response.writeHead(200, { "content-length": "2", connection: "close" });
        response.end("ok");
      },
    });

    const first = await answerOf(await open(server.port, ca), "GET / HTTP/1.1\r\nhost: x\r\n\r\n");
    expect(first.split("\r\n")[0]).toBe("HTTP/1.1 500 Internal Server Error");
    expect(errors.map((error) => error.message)).toContain("the handler broke");

    const second = await answerOf(await open(server.port, ca), "GET / HTTP/1.1\r\nhost: x\r\n\r\n");
    expect(second.split("\r\n")[0]).toBe("HTTP/1.1 200 OK");
  });

  it("drops the socket when an upgrade handler throws, and goes on serving", async () => {
    let calls = 0;
    const { server, ca, errors } = await serve({
      methods: {},
      upgrade: (_request, socket) => {
        calls += 1;
        if (calls === 1) {
          throw new Error("the upgrade broke");
        }
        refuseUpgrade(socket, 404, "nothing here");
      },
    });
    const upgrade = "GET /socket HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n";

    expect(await answerOf(await open(server.port, ca), upgrade)).toBe("");
    expect(errors.map((error) => error.message)).toContain("the upgrade broke");
    expect((await answerOf(await open(server.port, ca), upgrade)).split("\r\n")[0]).toBe("HTTP/1.1 404 Not Found");
  });

  it("survives a peer that resets the connection after its upgrade was refused", async () => {
    // A plain HTTP server, as the development console is: that is where node hands an upgraded
    // socket over with no `error` listener left on it at all.
    const server = createHttpServer();
    server.on("upgrade", guardedUpgrades((_request, socket) => refuseUpgrade(socket, 401, "sign in first"), undefined));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const upgrade = "GET /socket HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n";
    try {
      for (let round = 0; round < 3; round += 1) {
        const tcp = connectTcp(port, "127.0.0.1");
        tcp.on("error", () => undefined);
        await new Promise<void>((resolve) => tcp.once("connect", () => resolve()));
        tcp.write(upgrade);
        await pause(30);
        tcp.resetAndDestroy();
      }
      await pause(200);

      const answer = await new Promise<string>((resolve) => {
        const tcp = connectTcp(port, "127.0.0.1");
        let seen = "";
        tcp.on("data", (chunk: Buffer) => {
          seen += chunk.toString("latin1");
        });
        tcp.on("close", () => resolve(seen));
        tcp.on("connect", () => tcp.write(upgrade));
      });
      expect(answer.split("\r\n")[0]).toBe("HTTP/1.1 401 Unauthorized");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("survives a call whose stream is reset, without an error code, before its message ends", async () => {
    let reached = 0;
    const errors: Error[] = [];
    const server = await GrpcServer.start({
      port: 0,
      onError: (error) => errors.push(error),
      // Present as it is in `up`: serving pages beside gRPC is what switches node's compatibility
      // layer on for every stream, and that layer is part of how this fault arises.
      http1: (_request, response) => {
        response.writeHead(404).end();
      },
      methods: {
        "/test.Service/Call": async () => {
          reached += 1;
          return Buffer.alloc(0);
        },
      },
    });
    running.push(server);

    // Asked for before the session has connected, so the headers, part of a message and the reset
    // leave in one flight and arrive in one read: the server is then left with a stream that has
    // ended and closed but is not yet destroyed, and an `end` still to answer.
    for (let round = 0; round < 3; round += 1) {
      const hasty = connectHttp2(`http://127.0.0.1:${server.port}`);
      hasty.on("error", () => undefined);
      const stream = hasty.request({
        ":method": "POST",
        ":path": "/test.Service/Call",
        "content-type": "application/grpc",
      });
      stream.on("error", () => undefined);
      stream.write(Buffer.from([0, 0, 0]));
      stream.close(http2.NGHTTP2_NO_ERROR);
      await pause(120);
      hasty.destroy();
    }

    const session = connectHttp2(`http://127.0.0.1:${server.port}`);
    session.on("error", () => undefined);
    await new Promise<void>((resolve) => session.once("connect", () => resolve()));

    // Still there to be asked: a complete call on the same session is answered.
    const status = await new Promise<string | undefined>((resolve) => {
      const stream = session.request({
        ":method": "POST",
        ":path": "/test.Service/Call",
        "content-type": "application/grpc",
      });
      let seen: string | undefined;
      stream.on("trailers", (trailers) => {
        seen = String(trailers["grpc-status"]);
      });
      stream.on("response", (headers) => {
        if (headers["grpc-status"] !== undefined) {
          seen = String(headers["grpc-status"]);
        }
      });
      stream.on("close", () => resolve(seen));
      stream.on("data", () => undefined);
      stream.end(Buffer.from([0, 0, 0, 0, 0]));
    });
    session.close();
    expect(status).toBe("0");
    expect(reached).toBe(1);
  });
});
