/**
 * The one request this server makes to an address somebody else chose.
 *
 * The address is checked before anything is sent (src/collab/webhooks.ts). What is held here is
 * that the request then goes to the address that was checked: a name looked up a second time can
 * answer differently, and the second answer is the one a connection is made to.
 */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { postOutbound } from "../src/collab/outbound.js";
import {
  checkedAddresses,
  createWebhook,
  postToWebhook,
  setWebhookFetch,
  WEBHOOKS_FOR_EVERY_PROJECT,
  WEBHOOKS_PER_PROJECT,
} from "../src/collab/webhooks.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { setPolicy, WEBHOOKS_ALLOW_PRIVATE } from "../src/identity/policy.js";
import { createUser, requireUser } from "../src/identity/users.js";
import { createProject, newProjectId } from "../src/projects/registry.js";
import type { MethodContext } from "../src/team/methods.js";
import { HOOK_TEST_BURST, notifyMethods } from "../src/team/methods/notify.js";
import { TEAM_METHODS } from "../src/team/protocol.js";
import { useTemporaryRoots } from "./temporary.js";

const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);

const temporaryRoot = useTemporaryRoots("nlteam-outbound-");
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** A local server that records what it is sent and answers what it is told to. */
async function listening(answer: (seen: Seen) => { status: number; headers?: Record<string, string> } | "silence"): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server: Server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (chunk: Buffer) => parts.push(chunk));
    request.on("end", () => {
      const record = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body: Buffer.concat(parts).toString("utf8") };
      seen.push(record);
      const said = answer(record);
      if (said === "silence") return;
      response.writeHead(said.status, said.headers ?? {});
      response.end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { port: (server.address() as AddressInfo).port, seen };
}

const init = (extra: { addresses?: readonly string[]; timeoutMs?: number } = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: '{"hello":"there"}',
  redirect: "manual" as const,
  signal: AbortSignal.timeout(extra.timeoutMs ?? 3000),
  ...(extra.addresses === undefined ? {} : { addresses: extra.addresses }),
});

async function database(): Promise<DatabaseSync> {
  const opened = await openMigratedDatabase(identityLayout(await temporaryRoot()).databasePath);
  cleanups.push(() => opened.close());
  return opened;
}

describe("a request to an address that was checked", () => {
  it("connects to the address it was handed, whatever the name would answer now", async () => {
    const far = await listening(() => ({ status: 204 }));
    // A name nothing resolves: the only way this arrives is by the address given.
    const answer = await postOutbound(`http://hooks.example.invalid:${far.port}/in?x=1`, init({ addresses: ["127.0.0.1"] }));
    expect(answer.status).toBe(204);
    expect(far.seen).toHaveLength(1);
    expect(far.seen[0]).toMatchObject({ method: "POST", url: "/in?x=1", body: '{"hello":"there"}' });
    // The far end is still asked for by the name it was written as.
    expect(far.seen[0]?.headers.host).toBe(`hooks.example.invalid:${far.port}`);
  });

  it("answers a redirect as an answer and goes nowhere else", async () => {
    const elsewhere = await listening(() => ({ status: 200 }));
    const far = await listening(() => ({ status: 302, headers: { location: `http://127.0.0.1:${elsewhere.port}/internal` } }));
    const answer = await postOutbound(`http://127.0.0.1:${far.port}/in`, init());
    expect(answer.status).toBe(302);
    expect(elsewhere.seen).toHaveLength(0);
  });

  it("gives up when its time is up, and says that is what happened", async () => {
    const far = await listening(() => "silence");
    await expect(postOutbound(`http://127.0.0.1:${far.port}/in`, init({ timeoutMs: 200 }))).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("sends nothing to an address that is not http or https", async () => {
    await expect(postOutbound("file:///etc/passwd", init())).rejects.toThrow(/http/);
    await expect(postOutbound("ftp://example.com/x", init())).rejects.toThrow(/http/);
  });
});

describe("checking a webhook's address", () => {
  it("hands back the addresses it checked, which are the ones the request is pinned to", async () => {
    const opened = await database();
    await expect(checkedAddresses(opened, "https://hooks.example.com/x", async () => ["93.184.216.34", "2606:2800:220:1::1"])).resolves.toEqual({
      addresses: ["93.184.216.34", "2606:2800:220:1::1"],
    });
    await expect(checkedAddresses(opened, "https://8.8.8.8/x")).resolves.toEqual({ addresses: ["8.8.8.8"] });
  });

  it("refuses a name when any address it has is inside, however that address is written", async () => {
    const opened = await database();
    for (const answer of [["93.184.216.34", "10.0.0.5"], ["::ffff:7f00:1"], ["64:ff9b::a9fe:a9fe"], []]) {
      const checked = await checkedAddresses(opened, "https://hooks.example.com/x", async () => answer);
      expect("refusal" in checked, JSON.stringify(answer)).toBe(true);
    }
    expect("refusal" in (await checkedAddresses(opened, "http://[::ffff:127.0.0.1]:8080/x"))).toBe(true);
    expect("refusal" in (await checkedAddresses(opened, "http://2130706433/x"))).toBe(true);
    expect("refusal" in (await checkedAddresses(opened, "gopher://example.com/x", async () => ["93.184.216.34"]))).toBe(true);
  });

  it("gives up on a name that takes too long to look up", async () => {
    const opened = await database();
    const never = () => new Promise<readonly string[]>(() => undefined);
    const checked = await checkedAddresses(opened, "https://slow.example.com/x", never, 100);
    expect(checked).toEqual({ refusal: "no address found for that host" });
  });

  it("pins nothing where the operator allows addresses inside, and still posts", async () => {
    const opened = await database();
    setPolicy(opened, WEBHOOKS_ALLOW_PRIVATE, "on");
    const far = await listening(() => ({ status: 200 }));
    const outcome = await postToWebhook(opened, `http://127.0.0.1:${far.port}/in`, { headers: { "content-type": "application/json" }, body: "{}" });
    expect(outcome).toEqual({ status: 200 });
    expect(far.seen).toHaveLength(1);
  });

  it("posts nothing to an address inside, and says so without saying what is there", async () => {
    const opened = await database();
    const far = await listening(() => ({ status: 200 }));
    const outcome = await postToWebhook(opened, `http://127.0.0.1:${far.port}/in`, { headers: {}, body: "{}" });
    expect(outcome).toEqual({ status: 0, refusal: "this server does not post to addresses on its own network" });
    expect(far.seen).toHaveLength(0);
  });
});

describe("how many webhooks there may be", () => {
  it("is so many for one project and so many for every project, because each event goes to all of them", async () => {
    const opened = await database();
    await createUser(opened, hasher, { username: "ada", password: "a password nobody guesses", groups: ["admin"] });
    const ada = requireUser(opened, "ada");
    const project = createProject(opened, { id: newProjectId(), name: "harbour", createdBy: ada.id });
    const other = createProject(opened, { id: newProjectId(), name: "lighthouse", createdBy: ada.id });
    const make = (projectId: string | undefined, n: number) =>
      createWebhook(opened, ada, { ...(projectId === undefined ? {} : { projectId }), url: `https://hooks.example.com/${n}`, format: "json", events: ["commit"] });

    for (let n = 0; n < WEBHOOKS_PER_PROJECT; n += 1) make(project.id, n);
    expect(() => make(project.id, 999)).toThrow(/at most/);
    // Another project's are its own count.
    expect(() => make(other.id, 0)).not.toThrow();

    for (let n = 0; n < WEBHOOKS_FOR_EVERY_PROJECT; n += 1) make(undefined, n);
    expect(() => make(undefined, 999)).toThrow(/at most/);
  });
});

describe("trying a personal hook", () => {
  async function asking(groups: readonly string[]) {
    const opened = await database();
    await createUser(opened, hasher, { username: "bob", password: "a password nobody guesses", groups: [...groups] });
    const bob = requireUser(opened, "bob");
    const method = notifyMethods().find((each) => each.name === TEAM_METHODS.notificationsHookTest)!;
    const context = {
      options: { database: opened } as unknown as MethodContext["options"],
      user: bob,
      account: { username: bob.username, displayName: bob.displayName } as unknown as MethodContext["account"],
      publish: () => {},
      connection: { id: "c", kernel: { agree: () => {}, forget: () => {}, agreed: () => true } },
      presence: {} as MethodContext["presence"],
    } satisfies MethodContext;
    return { opened, ask: (url: string) => method.handle({ url }, context) as Promise<{ status: number }> };
  }

  it("is held to a pace, since each try is a request this server makes for somebody", async () => {
    setWebhookFetch(async () => ({ status: 204 }));
    cleanups.push(() => setWebhookFetch(undefined));
    const { ask } = await asking([]);
    for (let n = 0; n < HOOK_TEST_BURST; n += 1) await expect(ask("https://8.8.8.8/hook")).resolves.toEqual({ status: 204 });
    await expect(ask("https://8.8.8.8/hook")).rejects.toThrow(/moment/);
  });

  it("says only whether it worked where addresses inside are allowed, unless an operator asks", async () => {
    setWebhookFetch(async () => ({ status: 404 }));
    cleanups.push(() => setWebhookFetch(undefined));
    // Outside, the status is the far end's own business to show and helps whoever is setting a hook up.
    const outside = await asking([]);
    await expect(outside.ask("https://8.8.8.8/hook")).resolves.toEqual({ status: 404 });

    // Inside, a status tells an account what is listening on a network it may not be on.
    const member = await asking([]);
    setPolicy(member.opened, WEBHOOKS_ALLOW_PRIVATE, "on");
    await expect(member.ask("http://10.0.0.5:8080/admin")).resolves.toEqual({ status: 0 });

    const operator = await asking(["admin"]);
    setPolicy(operator.opened, WEBHOOKS_ALLOW_PRIVATE, "on");
    await expect(operator.ask("http://10.0.0.5:8080/admin")).resolves.toEqual({ status: 404 });
  });
});
