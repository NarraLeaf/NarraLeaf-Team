/**
 * Webhooks: this server posting its events to a chat room or another service.
 *
 * Operators alone make them, because a webhook is this server making requests
 * to an address somebody typed — the one place Team reaches out rather than
 * being reached. What it sends is bounded the same way:
 *
 *  - **http and https only**, no redirects followed, five seconds and done.
 *    A delivery that fails is recorded (`last_status`, 0 for no answer) and not
 *    retried; the next event is the next attempt.
 *  - **Signed.** A `json` body carries `X-NLTeam-Signature: sha256=<hex>`, the
 *    HMAC-SHA256 of the body under the secret shown once when the webhook was
 *    made. The chat formats (`slack`, `discord`, `feishu`) are those services'
 *    incoming-webhook shapes, one line of text, and carry the header too.
 *  - **Nothing a member could not see.** A project's event goes only to webhooks
 *    for that project or for every project, and says what the project's own
 *    activity feed would.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { DatabaseSync } from "node:sqlite";

import { integerColumn, optionalIntegerColumn, optionalTextColumn, textColumn, type Row } from "../identity/database.js";
import { findUserById, type UserRecord } from "../identity/users.js";
import { findProjectById } from "../projects/registry.js";
import { isPrivateAddress, parseIp, policySwitch, WEBHOOKS_ALLOW_PRIVATE } from "../identity/policy.js";
import { detached } from "./background.js";
import { postOutbound } from "./outbound.js";
import {
  TEAM_WEBHOOK_EVENTS,
  TEAM_WEBHOOK_FORMATS,
  type TeamWebhook,
  type TeamWebhookDelivery,
  type TeamWebhookEvent,
  type TeamWebhookFormat,
} from "../team/protocol.js";

export const WEBHOOK_TIMEOUT_MS = 5_000;
const URL_LIMIT = 2048;

/**
 * How many webhooks one project may have, and how many there may be for every project.
 *
 * An event is posted to each webhook that hears it, so the count is how many requests this
 * server makes, and how many deliveries it writes, each time anybody in a project does
 * anything. A project's owner makes its webhooks, and with no ceiling a few hundred of them
 * turned every chat message into a few hundred requests. A team posts to a chat room or two
 * and perhaps a build machine.
 */
export const WEBHOOKS_PER_PROJECT = 20;
export const WEBHOOKS_FOR_EVERY_PROJECT = 50;

export interface WebhookRecord {
  readonly id: string;
  readonly projectId: string | undefined;
  readonly url: string;
  readonly format: TeamWebhookFormat;
  readonly events: readonly TeamWebhookEvent[];
  readonly secret: string;
  readonly createdBy: string | undefined;
  readonly createdAt: number;
  readonly lastStatus: number | undefined;
  readonly lastAt: number | undefined;
}

export class WebhookRefusal extends Error {
  constructor(
    readonly code: "bad-params" | "not-found",
    message: string,
  ) {
    super(message);
  }
}

/** Something that happened, as a webhook is told it. */
export interface WebhookEvent {
  readonly type: TeamWebhookEvent;
  readonly projectId: string;
  /** One line a person can read: "ada committed: tidy chapter 3". */
  readonly summary: string;
  /** Who did it, by username, where somebody did. */
  readonly actor?: string;
  /** Whatever else identifies it — a revision, a thread, a to-do — by id. Never text. */
  readonly ref?: string;
}

function toRecord(row: Row): WebhookRecord {
  let events: TeamWebhookEvent[] = [];
  try {
    const parsed = JSON.parse(textColumn(row, "events")) as unknown;
    if (Array.isArray(parsed)) events = parsed.filter((e): e is TeamWebhookEvent => (TEAM_WEBHOOK_EVENTS as readonly unknown[]).includes(e));
  } catch {
    events = [];
  }
  const format = textColumn(row, "format");
  return {
    id: textColumn(row, "id"),
    projectId: optionalTextColumn(row, "project_id"),
    url: textColumn(row, "url"),
    format: (TEAM_WEBHOOK_FORMATS as readonly string[]).includes(format) ? (format as TeamWebhookFormat) : "json",
    events,
    secret: textColumn(row, "secret"),
    createdBy: optionalTextColumn(row, "created_by"),
    createdAt: integerColumn(row, "created_at"),
    lastStatus: optionalIntegerColumn(row, "last_status"),
    lastAt: optionalIntegerColumn(row, "last_at"),
  };
}

export function webhookView(database: DatabaseSync, hook: WebhookRecord): TeamWebhook {
  const by = hook.createdBy === undefined ? undefined : findUserById(database, hook.createdBy)?.username;
  return {
    id: hook.id,
    ...(hook.projectId === undefined ? {} : { project: hook.projectId }),
    url: hook.url,
    format: hook.format,
    events: hook.events,
    ...(by === undefined ? {} : { createdBy: by }),
    createdAt: hook.createdAt,
    ...(hook.lastStatus === undefined ? {} : { lastStatus: hook.lastStatus }),
    ...(hook.lastAt === undefined ? {} : { lastAt: hook.lastAt }),
  };
}

export function listWebhooks(database: DatabaseSync): WebhookRecord[] {
  return (database.prepare("SELECT * FROM webhooks ORDER BY created_at").all() as Row[]).map(toRecord);
}

export function findWebhook(database: DatabaseSync, id: string): WebhookRecord | undefined {
  const row = database.prepare("SELECT * FROM webhooks WHERE id = ?").get(id) as Row | undefined;
  return row === undefined ? undefined : toRecord(row);
}

/** The address, checked: http or https, no credentials in it, not too long. */
export function checkWebhookUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookRefusal("bad-params", "that is not an address");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new WebhookRefusal("bad-params", "a webhook posts to http or https");
  if (url.username !== "" || url.password !== "") throw new WebhookRefusal("bad-params", "put a token in the path or query, not as a username and password");
  if (raw.length > URL_LIMIT) throw new WebhookRefusal("bad-params", "that address is too long");
  return url.toString();
}

export function createWebhook(
  database: DatabaseSync,
  actor: UserRecord,
  input: { projectId?: string; url: string; format: TeamWebhookFormat; events: readonly TeamWebhookEvent[] },
  now = Date.now(),
): WebhookRecord {
  if (input.projectId !== undefined && findProjectById(database, input.projectId) === undefined) {
    throw new WebhookRefusal("not-found", "there is no project of that id on this server");
  }
  if (input.events.length === 0) throw new WebhookRefusal("bad-params", "name at least one event");
  const most = input.projectId === undefined ? WEBHOOKS_FOR_EVERY_PROJECT : WEBHOOKS_PER_PROJECT;
  const held = database
    .prepare(input.projectId === undefined ? "SELECT COUNT(*) AS n FROM webhooks WHERE project_id IS NULL" : "SELECT COUNT(*) AS n FROM webhooks WHERE project_id = ?")
    .get(...(input.projectId === undefined ? [] : [input.projectId])) as Row;
  if (integerColumn(held, "n") >= most) {
    throw new WebhookRefusal(
      "bad-params",
      input.projectId === undefined
        ? `there are at most ${most} webhooks for every project; delete one first`
        : `a project has at most ${most} webhooks; delete one first`,
    );
  }
  const id = randomUUID();
  const secret = randomBytes(24).toString("base64url");
  database
    .prepare(
      "INSERT INTO webhooks (id, project_id, url, format, events, secret, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(id, input.projectId ?? null, checkWebhookUrl(input.url), input.format, JSON.stringify([...new Set(input.events)]), secret, actor.id, now);
  return findWebhook(database, id) as WebhookRecord;
}

export function deleteWebhook(database: DatabaseSync, id: string): boolean {
  return Number(database.prepare("DELETE FROM webhooks WHERE id = ?").run(id).changes) > 0;
}

/**
 * Text as a chat service's incoming webhook takes it: said, and not obeyed.
 *
 * What this server posts is mostly somebody's words — a commit message, the first line of a
 * thread, the name a guest typed on a share link — and each of these services reads some
 * characters in a message as orders rather than as text. A commit message of `<!channel>`
 * notified a whole Slack workspace; `<https://evil.example|sign in again>` put a link under
 * words of the writer's choosing, in a message that arrives under this server's name;
 * `@everyone` did the first of those on Discord and `<at user_id="all">` on Feishu.
 *
 *  - **Slack** reads `<...>` as a mention or a link and `&...;` as an entity. Its own rule for
 *    text that is only text is to escape exactly `&`, `<` and `>`, and that is what is done.
 *  - **Discord** is told to notify nobody (`allowed_mentions`), which is its own switch for it
 *    and leaves the text as written.
 *  - **Feishu** reads `<at ...>` as a mention and has no escape for it, so the `<` that would
 *    open one is written as its full-width twin: the line reads the same and names nobody.
 *
 * `text` is the whole line, this server's own words included. None of those words contains a
 * character these rules touch, so nothing of the server's is changed by going through here.
 */
export function chatMessage(format: "slack" | "discord" | "feishu", text: string): Record<string, unknown> {
  switch (format) {
    case "slack":
      return { text: text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") };
    case "discord":
      return { content: text.slice(0, 2000), allowed_mentions: { parse: [] } };
    case "feishu":
      return { msg_type: "text", content: { text: text.replace(/<(?=\s*\/?\s*at\b)/giu, "＜") } };
  }
}

/** The body for one webhook, and its signature. */
export function webhookBody(hook: Pick<WebhookRecord, "format" | "secret">, event: WebhookEvent, projectName: string, at: number): { body: string; signature: string } {
  const line = `[${projectName}] ${event.summary}`;
  // A receiver of plain JSON is handed data: what it shows of it, and how, is its own to decide.
  const payload =
    hook.format === "json"
      ? { event: event.type, project: { id: event.projectId, name: projectName }, summary: event.summary, actor: event.actor, ref: event.ref, at }
      : chatMessage(hook.format, line);
  const body = JSON.stringify(payload);
  return { body, signature: `sha256=${createHmac("sha256", hook.secret).update(body).digest("hex")}` };
}

export type WebhookFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    redirect: "manual";
    signal: AbortSignal;
    /** The addresses the host was checked at, which the connection is then made to. See ./outbound.ts. */
    addresses?: readonly string[];
  },
) => Promise<{ status: number }>;

/** Waits before each retry, in seconds: five more tries over about thirteen minutes. */
export const WEBHOOK_RETRY_SECONDS: readonly number[] = [1, 5, 30, 120, 600];
/** Deliveries kept per webhook; older ones go when a new one is written. */
export const WEBHOOK_DELIVERIES_KEPT = 200;

/** Answers worth trying again: nothing at all, too many requests, or the far end failing. */
export function worthRetrying(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export type WebhookResolver = (host: string) => Promise<readonly string[]>;

const resolveHost: WebhookResolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * How long a name may take to look up. The platform's lookup has no clock of its own and runs on
 * a small pool of threads the whole process shares, so a name served by a resolver that never
 * answers would otherwise hold one of them for as long as that resolver liked.
 */
const LOOKUP_TIMEOUT_MS = 5_000;

const INSIDE = "this server does not post to addresses on its own network";
const NO_ADDRESS = "no address found for that host";

/** Why an address is not posted to, or the addresses it was checked at (none where nothing is checked). */
export type CheckedAddresses = { readonly refusal: string } | { readonly addresses?: readonly string[] };

/**
 * Look at where an address leads before anything is sent to it.
 *
 * An address on this machine or its network is refused unless the operator allows them
 * (`webhooks.allow_private`). A name is looked up, every address it has is checked, and one
 * address inside refuses the name. What comes back for a name that passed is those addresses,
 * and the request is then made to them and not to whatever the name answers a moment later
 * (./outbound.ts): checking one answer and connecting to another was the way round this.
 */
export async function checkedAddresses(
  database: DatabaseSync,
  raw: string,
  resolver: WebhookResolver = resolveHost,
  lookupTimeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<CheckedAddresses> {
  if (policySwitch(database, WEBHOOKS_ALLOW_PRIVATE)) return {};
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { refusal: "that is not an address" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { refusal: "a webhook posts to http or https" };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return { refusal: INSIDE };
  let addresses: readonly string[];
  if (parseIp(host) !== undefined) {
    addresses = [host];
  } else {
    let timer: NodeJS.Timeout | undefined;
    try {
      addresses = await Promise.race([
        resolver(host),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("the lookup took too long")), lookupTimeoutMs);
        }),
      ]);
    } catch {
      return { refusal: NO_ADDRESS };
    } finally {
      clearTimeout(timer);
    }
  }
  if (addresses.length === 0) return { refusal: NO_ADDRESS };
  if (addresses.some(isPrivateAddress)) return { refusal: INSIDE };
  return { addresses };
}

/** {@link checkedAddresses}, for a caller that only needs to know whether to go ahead. */
export async function webhookAddressRefusal(database: DatabaseSync, raw: string, resolver: WebhookResolver = resolveHost): Promise<string | undefined> {
  const checked = await checkedAddresses(database, raw, resolver);
  return "refusal" in checked ? checked.refusal : undefined;
}

/**
 * Check an address and post to it, once: what every sender here does, in one place.
 *
 * Answers the status, 0 when nothing answered. `refusal` is this server declining to send;
 * `error` is one of two sentences about the far end, because whatever more a failed connection
 * says is a description of a network the caller may not be on.
 */
export async function postToWebhook(
  database: DatabaseSync,
  url: string,
  message: { readonly headers: Record<string, string>; readonly body: string },
  options: { readonly fetchImpl?: WebhookFetch; readonly resolver?: WebhookResolver } = {},
): Promise<{ status: number; refusal?: string; error?: string }> {
  // A test that hands over its own fetch and no resolver is posting to nothing real.
  const checked: CheckedAddresses =
    options.fetchImpl !== undefined && options.resolver === undefined ? {} : await checkedAddresses(database, url, options.resolver);
  if ("refusal" in checked) return { status: 0, refusal: checked.refusal };
  try {
    const answer = await (options.fetchImpl ?? webhookFetch())(url, {
      method: "POST",
      headers: message.headers,
      body: message.body,
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      ...(checked.addresses === undefined ? {} : { addresses: checked.addresses }),
    });
    return { status: answer.status };
  } catch (failure) {
    return { status: 0, error: failure instanceof Error && failure.name === "TimeoutError" ? "no answer in time" : "could not connect" };
  }
}

export interface WebhookDeliveryRecord {
  readonly id: number;
  readonly webhookId: string;
  readonly event: TeamWebhookEvent;
  readonly projectId: string | undefined;
  readonly summary: string;
  readonly body: string;
  readonly signature: string;
  readonly attempts: number;
  readonly status: number;
  readonly error: string | undefined;
  readonly at: number;
  readonly lastAt: number | undefined;
  readonly nextAt: number | undefined;
}

function toDelivery(row: Row): WebhookDeliveryRecord {
  return {
    id: integerColumn(row, "id"),
    webhookId: textColumn(row, "webhook_id"),
    event: textColumn(row, "event") as TeamWebhookEvent,
    projectId: optionalTextColumn(row, "project_id"),
    summary: textColumn(row, "summary"),
    body: textColumn(row, "body"),
    signature: textColumn(row, "signature"),
    attempts: integerColumn(row, "attempts"),
    status: integerColumn(row, "status"),
    error: optionalTextColumn(row, "error"),
    at: integerColumn(row, "at"),
    lastAt: optionalIntegerColumn(row, "last_at"),
    nextAt: optionalIntegerColumn(row, "next_at"),
  };
}

export function webhookDeliveryView(delivery: WebhookDeliveryRecord): TeamWebhookDelivery {
  return {
    id: delivery.id,
    webhook: delivery.webhookId,
    event: delivery.event,
    ...(delivery.projectId === undefined ? {} : { project: delivery.projectId }),
    summary: delivery.summary,
    attempts: delivery.attempts,
    status: delivery.status,
    ...(delivery.error === undefined ? {} : { error: delivery.error }),
    at: delivery.at,
    ...(delivery.lastAt === undefined ? {} : { lastAt: delivery.lastAt }),
    ...(delivery.nextAt === undefined ? {} : { nextAt: delivery.nextAt }),
  };
}

export function listWebhookDeliveries(database: DatabaseSync, webhookId: string, limit = 50): WebhookDeliveryRecord[] {
  return (database.prepare("SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT ?").all(webhookId, limit) as Row[]).map(toDelivery);
}

export function findWebhookDelivery(database: DatabaseSync, id: number): WebhookDeliveryRecord | undefined {
  const row = database.prepare("SELECT * FROM webhook_deliveries WHERE id = ?").get(id) as Row | undefined;
  return row === undefined ? undefined : toDelivery(row);
}

/** Write down that an event is going to a webhook, keeping the latest few hundred. */
export function recordWebhookDelivery(database: DatabaseSync, hook: WebhookRecord, event: WebhookEvent, now = Date.now()): WebhookDeliveryRecord {
  const project = findProjectById(database, event.projectId);
  const { body, signature } = webhookBody(hook, event, project?.name ?? event.projectId, now);
  const id = Number(
    database
      .prepare("INSERT INTO webhook_deliveries (webhook_id, event, project_id, summary, body, signature, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(hook.id, event.type, event.projectId, event.summary, body, signature, now).lastInsertRowid,
  );
  database
    .prepare(
      "DELETE FROM webhook_deliveries WHERE webhook_id = ? AND id NOT IN (SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT ?)",
    )
    .run(hook.id, hook.id, WEBHOOK_DELIVERIES_KEPT);
  return findWebhookDelivery(database, id) as WebhookDeliveryRecord;
}

export interface DeliveryOptions {
  readonly fetchImpl?: WebhookFetch;
  /** Skip the check for private addresses (a test posting to a fake fetch). */
  readonly resolver?: WebhookResolver;
  readonly now?: number;
}

/**
 * Post one recorded delivery, once. Writes down the answer and, when it is worth another go and
 * tries are left, when that is. Answers the status, 0 for no answer.
 */
export async function attemptDelivery(database: DatabaseSync, deliveryId: number, options: DeliveryOptions = {}): Promise<number> {
  const delivery = findWebhookDelivery(database, deliveryId);
  if (delivery === undefined) return 0;
  const hook = findWebhook(database, delivery.webhookId);
  if (hook === undefined) return 0;
  const now = options.now ?? Date.now();
  const outcome = await postToWebhook(
    database,
    hook.url,
    {
      headers: { "content-type": "application/json", "user-agent": "nlteam-webhook", "x-nlteam-event": delivery.event, "x-nlteam-signature": delivery.signature, "x-nlteam-delivery": String(delivery.id) },
      body: delivery.body,
    },
    options,
  );
  const status = outcome.status;
  const refusal = outcome.refusal;
  const error = refusal ?? outcome.error ?? (status >= 300 ? `answered ${status}` : undefined);
  const attempts = delivery.attempts + 1;
  // A refusal will refuse again; nothing else is worth more tries than the schedule has.
  const wait = refusal === undefined && worthRetrying(status) ? WEBHOOK_RETRY_SECONDS[attempts - 1] : undefined;
  const nextAt = wait === undefined ? null : now + wait * 1000;
  try {
    database
      .prepare("UPDATE webhook_deliveries SET attempts = ?, status = ?, error = ?, last_at = ?, next_at = ? WHERE id = ?")
      .run(attempts, status, error ?? null, now, nextAt, delivery.id);
    database.prepare("UPDATE webhooks SET last_status = ?, last_at = ? WHERE id = ?").run(status, now, hook.id);
  } catch {
    // The database closed while the request was out (a server shutting down): nothing to record into.
  }
  return status;
}

/** Post to one webhook now, recording it; answers the status, 0 for no answer. No retries. */
export async function deliverOne(
  database: DatabaseSync,
  hook: WebhookRecord,
  event: WebhookEvent,
  fetchImpl?: WebhookFetch,
  now = Date.now(),
): Promise<number> {
  const delivery = recordWebhookDelivery(database, hook, event, now);
  const status = await attemptDelivery(database, delivery.id, { ...(fetchImpl === undefined ? {} : { fetchImpl }), now });
  try {
    database.prepare("UPDATE webhook_deliveries SET next_at = NULL WHERE id = ?").run(delivery.id);
  } catch {
    // closed under us
  }
  return status;
}

/** The webhooks one event goes to. */
export function webhooksFor(database: DatabaseSync, event: WebhookEvent): WebhookRecord[] {
  return listWebhooks(database).filter(
    (hook) => (hook.projectId === undefined || hook.projectId === event.projectId) && hook.events.includes(event.type),
  );
}

let fetchForEvents: WebhookFetch | undefined;
/** For tests: what posts events. Undefined puts the platform's fetch back. */
export function setWebhookFetch(next: WebhookFetch | undefined): void {
  fetchForEvents = next;
}

/** What posts to an outside address now: the test's, or the platform's. Personal digest hooks use it too. */
export function webhookFetch(): WebhookFetch {
  return fetchForEvents ?? postOutbound;
}

const retryTimers = new Map<number, NodeJS.Timeout>();

/**
 * Try a delivery, and keep trying on the schedule while it fails.
 *
 * Nobody waits for it, and a retry is started by a timer with nobody to tell at all, so what
 * goes wrong here is logged and goes no further: see ./background.ts.
 */
export function sendDelivery(database: DatabaseSync, deliveryId: number): void {
  detached(
    attemptDelivery(database, deliveryId, fetchForEvents === undefined ? {} : { fetchImpl: fetchForEvents }).then(() => {
      let next: WebhookDeliveryRecord | undefined;
      try {
        next = findWebhookDelivery(database, deliveryId);
      } catch {
        return;
      }
      if (next?.nextAt !== undefined) scheduleDelivery(database, next.id, next.nextAt);
    }),
    "a webhook delivery",
  );
}

function scheduleDelivery(database: DatabaseSync, deliveryId: number, at: number): void {
  clearTimeout(retryTimers.get(deliveryId));
  const timer = setTimeout(() => {
    retryTimers.delete(deliveryId);
    sendDelivery(database, deliveryId);
  }, Math.max(0, at - Date.now()));
  // A retry is never a reason to keep the process alive.
  timer.unref();
  retryTimers.set(deliveryId, timer);
}

/** Pick up the retries a previous run left waiting. What starting the server does. */
export function resumeWebhookDeliveries(database: DatabaseSync): number {
  const due = database.prepare("SELECT id, next_at FROM webhook_deliveries WHERE next_at IS NOT NULL").all() as Row[];
  for (const row of due) scheduleDelivery(database, integerColumn(row, "id"), integerColumn(row, "next_at"));
  return due.length;
}

/** Forget every waiting retry. What stopping the server does. */
export function stopWebhookDeliveries(): void {
  for (const timer of retryTimers.values()) clearTimeout(timer);
  retryTimers.clear();
}

/** Send a past delivery again, as a new delivery of the same body. Answers the new one. */
export function redeliver(database: DatabaseSync, deliveryId: number, now = Date.now()): WebhookDeliveryRecord | undefined {
  const past = findWebhookDelivery(database, deliveryId);
  if (past === undefined) return undefined;
  const id = Number(
    database
      .prepare("INSERT INTO webhook_deliveries (webhook_id, event, project_id, summary, body, signature, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(past.webhookId, past.event, past.projectId ?? null, past.summary, past.body, past.signature, now).lastInsertRowid,
  );
  sendDelivery(database, id);
  return findWebhookDelivery(database, id);
}

/** Tell every webhook that wants it. Fire and forget: nothing waits on a chat room. */
export function emitWebhookEvent(database: DatabaseSync, event: WebhookEvent): void {
  let deliveries: WebhookDeliveryRecord[];
  try {
    deliveries = webhooksFor(database, event).map((hook) => recordWebhookDelivery(database, hook, event));
  } catch {
    return;
  }
  for (const delivery of deliveries) sendDelivery(database, delivery.id);
}
