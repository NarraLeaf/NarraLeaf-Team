/**
 * A request line nobody can read is answered, not thrown.
 *
 * Each of these used to end the process: the target was parsed in the listener's own callback,
 * where an exception has nobody to catch it, so one request from anybody who could reach the port
 * took the server down for everybody. They are sent as raw bytes because no HTTP client will write
 * such a request line, which is exactly why nothing had ever sent one.
 */
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { identityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { IdentityEndpoint } from "../src/identity/endpoint.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { SignInLimiter } from "../src/identity/signin.js";
import { createTeamSocket } from "../src/team/endpoint.js";
import type { TeamService } from "../src/team/service.js";
import { webHandler } from "../src/web/router.js";
import { decodeSegment, pathOf } from "../src/web/target.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-target-");

const servers: Server[] = [];
const endpoints: IdentityEndpoint[] = [];
const databases: DatabaseSync[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const endpoint of endpoints.splice(0)) {
    await endpoint.close();
  }
  for (const database of databases.splice(0)) {
    database.close();
  }
});

/** Send bytes to a port and read whatever comes back until the peer closes or goes quiet. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let answer = "";
    const done = (): void => {
      socket.destroy();
      resolve(answer);
    };
    const quiet = setTimeout(done, 1500);
    socket.on("connect", () => socket.write(text));
    socket.on("data", (chunk: Buffer) => {
      answer += chunk.toString("latin1");
    });
    socket.on("close", () => {
      clearTimeout(quiet);
      resolve(answer);
    });
    socket.on("error", (error) => {
      clearTimeout(quiet);
      reject(error);
    });
  });
}

const statusOf = (answer: string): string => answer.split("\r\n")[0] ?? "";

async function harness(): Promise<number> {
  const root = await temporaryRoot();
  const layout = identityLayout(root);
  const database = await openMigratedDatabase(layout.databasePath);
  databases.push(database);
  const service: TeamService = {
    database,
    keys: await KeyStore.open(layout.keysDir),
    config: identityConfig({}),
    root,
    dataPort: 1,
    healthPort: 1,
    signIns: new SignInLimiter(),
  };
  const socket = createTeamSocket({ service, version: "0.0.0-test", host: "127.0.0.1" });
  const server = createServer(webHandler(() => ({}) as never, { console: { service } }));
  server.on("upgrade", (request, duplex, head) => {
    if (!socket.handleUpgrade(request, duplex, head)) {
      duplex.destroy();
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as AddressInfo).port;
}

describe("a request target that cannot be read", () => {
  it("is read as no path at all", () => {
    expect(pathOf({ url: "//[" } as never)).toBeUndefined();
    expect(pathOf({ url: "//a:b/" } as never)).toBeUndefined();
    expect(pathOf({ url: "/console/?next=%zz" } as never)).toBe("/console/");
    expect(decodeSegment("%zz")).toBeUndefined();
    expect(decodeSegment("a%20b")).toBe("a b");
  });

  it("is answered 400 by the web handler, which then goes on serving", async () => {
    const port = await harness();
    expect(statusOf(await raw(port, "GET //[ HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n"))).toBe(
      "HTTP/1.1 400 Bad Request",
    );
    expect(statusOf(await raw(port, "GET /api/team/v1/ping HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n"))).toBe(
      "HTTP/1.1 204 No Content",
    );
  });

  it("is refused as an upgrade in HTTP rather than thrown", async () => {
    const port = await harness();
    const upgrade =
      "GET //[ HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: websocket\r\n" +
      "sec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
    expect(statusOf(await raw(port, upgrade))).toBe("HTTP/1.1 400 Bad Request");
    expect(statusOf(await raw(port, "GET /api/team/v1/ping HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n"))).toBe(
      "HTTP/1.1 204 No Content",
    );
  });

  it("is answered 400 where a console route decodes a name out of the path", async () => {
    const port = await harness();
    for (const target of ["/api/console/v1/backups/%zz", "/api/console/v1/projects/%zz/export"]) {
      expect(statusOf(await raw(port, `GET ${target} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`)), target).toBe(
        "HTTP/1.1 400 Bad Request",
      );
    }
    expect(statusOf(await raw(port, "GET /api/team/v1/ping HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n"))).toBe(
      "HTTP/1.1 204 No Content",
    );
  });

  it("is answered 400 by the loopback endpoint too", async () => {
    const keys = await KeyStore.open(identityLayout(await temporaryRoot()).keysDir);
    const endpoint = await IdentityEndpoint.start({ port: 0, jwks: () => keys.jwks(), version: "0.0.0-test" });
    endpoints.push(endpoint);
    const port = Number(new URL(endpoint.url).port);
    expect(statusOf(await raw(port, "GET //[ HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n"))).toBe(
      "HTTP/1.1 400 Bad Request",
    );
    expect(statusOf(await raw(port, "GET /health HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n"))).toBe(
      "HTTP/1.1 200 OK",
    );
  });
});
