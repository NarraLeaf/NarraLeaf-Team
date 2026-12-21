/**
 * One session, handed its parts directly: what it does when something it
 * depends on fails underneath it.
 */
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher } from "../src/identity/passwords.js";
import { createUser, requireUser } from "../src/identity/users.js";
import { teamMethods } from "../src/team/endpoint.js";
import { TeamHub } from "../src/team/hub.js";
import { methodTable } from "../src/team/methods.js";
import { TeamPresence } from "../src/team/presence.js";
import { TEAM_METHODS } from "../src/team/protocol.js";
import type { TeamService } from "../src/team/service.js";
import { TeamSession, type SessionIdentity } from "../src/team/session.js";
import { CLOSE, type WebSocketConnection } from "../src/team/websocket.js";
import { useTemporaryRoots } from "./temporary.js";

const temporaryRoot = useTemporaryRoots("nlteam-session-");
const hasher = new ScryptPasswordHasher({ cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 });
const databases: DatabaseSync[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (databases.length > 0) {
    databases.pop()?.close();
  }
});

interface Sent {
  t: string;
  id?: number;
  code?: string;
  message?: string;
}

/** A session with a stand-in for its socket, and an `identify` the test decides the answer of. */
async function opened(): Promise<{
  session: TeamSession;
  frames: Sent[];
  closes: Array<{ code: number; reason: string }>;
  lines: string[];
  fails: { with?: Error };
  hub: TeamHub;
}> {
  const database = await openMigratedDatabase(identityLayout(await temporaryRoot()).databasePath);
  databases.push(database);
  await createUser(database, hasher, { username: "ada", displayName: "Ada", password: "correct horse battery staple" });
  const user = requireUser(database, "ada");

  const frames: Sent[] = [];
  const closes: Array<{ code: number; reason: string }> = [];
  const lines: string[] = [];
  const fails: { with?: Error } = {};
  const connection = {
    id: "connection-1",
    send: (text: string) => void frames.push(JSON.parse(text) as Sent),
    close: (code: number, reason: string) => void closes.push({ code, reason }),
  } as unknown as WebSocketConnection;
  const hub = new TeamHub();
  const session = new TeamSession({
    connection,
    hub,
    service: { database, log: (line: string) => void lines.push(line) } as unknown as TeamService,
    methods: methodTable(teamMethods()),
    presence: new TeamPresence((topic, payload) => hub.publish(topic, payload)),
    identify: (): SessionIdentity => {
      if (fails.with !== undefined) throw fails.with;
      return { kind: "identified", user };
    },
    user,
    serverName: "test",
    version: "0.0.0-test",
    capabilities: () => ["session"],
  });
  return { session, frames, closes, lines, fails, hub };
}

describe("a session when something under it fails", () => {
  // None of these may throw. A frame arrives inside a socket's event and the
  // revalidation runs inside a timer: there is nobody above either to catch
  // anything, and this process has no last-resort handler on purpose, so what
  // is thrown there is the server going down for everybody connected to it.

  it("ends, and only it, when identifying the caller of a call throws", async () => {
    const { session, frames, closes, lines, fails } = await opened();
    fails.with = new Error("database is locked");

    expect(() => session.receive(JSON.stringify({ t: "call", id: 1, method: TEAM_METHODS.serverPing }))).not.toThrow();

    expect(frames.at(-1)).toMatchObject({ t: "bye", code: "internal" });
    // What went wrong is this server's business: it goes to the log and not down the socket.
    expect(frames.at(-1)?.message).not.toContain("locked");
    expect(closes).toEqual([{ code: CLOSE.internal, reason: frames.at(-1)?.message }]);
    expect(lines.some((line) => line.includes("database is locked"))).toBe(true);
  });

  it("ends when a subscription cannot be judged", async () => {
    const { session, frames, closes, lines, fails } = await opened();
    fails.with = new Error("disk I/O error");

    expect(() => session.receive(JSON.stringify({ t: "subscribe", id: 2, topic: "projects" }))).not.toThrow();

    expect(frames.at(-1)).toMatchObject({ t: "bye", code: "internal" });
    expect(closes).toHaveLength(1);
    expect(lines.some((line) => line.includes("disk I/O error"))).toBe(true);
  });

  it("ends when the revalidation that runs on a timer throws", async () => {
    vi.useFakeTimers();
    const { frames, closes, lines, fails } = await opened();
    fails.with = new Error("database is locked");

    expect(() => vi.advanceTimersByTime(31_000)).not.toThrow();

    expect(frames.at(-1)).toMatchObject({ t: "bye", code: "internal" });
    expect(closes).toHaveLength(1);
    expect(lines.some((line) => line.includes("database is locked"))).toBe(true);
    // Ended once: the timer went with the session.
    expect(() => vi.advanceTimersByTime(120_000)).not.toThrow();
    expect(closes).toHaveLength(1);
  });

  it("does not stop the others being asked when one session's recheck throws", async () => {
    const first = await opened();
    first.fails.with = new Error("database is locked");

    expect(() => first.hub.recheck(first.session.userId)).not.toThrow();
    expect(first.frames.at(-1)).toMatchObject({ t: "bye", code: "internal" });
  });

  it("goes on answering when nothing is wrong", async () => {
    const { session, frames, closes } = await opened();
    session.receive(JSON.stringify({ t: "call", id: 3, method: TEAM_METHODS.serverPing }));
    await vi.waitFor(() => expect(frames.some((frame) => frame.t === "result" && frame.id === 3)).toBe(true));
    expect(closes).toEqual([]);
  });
});
