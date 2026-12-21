/**
 * Avatars: an account's face.
 *
 *     PUT    /api/console/v1/avatar                       the signed-in account's new image (body: the bytes)
 *     DELETE /api/console/v1/avatar                       take it away
 *     GET    /api/team/v1/avatars/{username}/{file}       one account's current image
 *     PUT    /api/console/v1/brand/signin-image          an operator sets the sign-in page's picture
 *     GET    /api/team/v1/brand/signin-image/{file}      that picture, to anybody
 *
 * The console crops and re-encodes a picture in the browser before it sends it
 * (a canvas re-encode drops whatever metadata the original carried); this
 * server holds no image library and does not decode it. What it does check is
 * that the bytes are the PNG, JPEG or WebP they claim to be, by their magic
 * number, and that they are small. Stored under avatars/ in the storage root,
 * named by their SHA-256, so an avatar's address changes when it does and can
 * be cached for ever; served with `nosniff` and a sandbox, to signed-in callers
 * only.
 *
 * A file is kept for as long as something names it and no longer: when a
 * picture is replaced or taken away, the file it was goes with it unless
 * another account has the same one. The same is so of the logo and the sign-in
 * picture, which share a directory and so may share a file. Before this each
 * file stayed for ever, and an account changing its picture in a loop was an
 * account filling the disk half a megabyte at a time.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import { accountPolicy, FIXED_BY_ADMIN } from "../identity/accountPolicy.js";
import { identifyCaller } from "../identity/bearer.js";
import { findUser, isOperator, type UserRecord } from "../identity/users.js";
import { setBrandLogo, setSigninImage, storedBrand, storedSigninLook } from "../identity/settings.js";
import { identifyWebSession, webSessionCookie } from "../identity/websessions.js";
import type { TeamService } from "../team/service.js";
import { sameOrigin } from "./origin.js";
import { answering, refuse, sendJson } from "./studio.js";

export const AVATAR_PATH = "/api/console/v1/avatar";
const SERVE_PREFIX = "/api/team/v1/avatars/";
export const LOGO_PATH = "/api/console/v1/brand/logo";
export const LOGO_SERVE_PREFIX = "/api/team/v1/brand/logo/";
export const SIGNIN_IMAGE_PATH = "/api/console/v1/brand/signin-image";
export const SIGNIN_IMAGE_SERVE_PREFIX = "/api/team/v1/brand/signin-image/";

/** The largest sign-in picture: a wide photograph, re-encoded by the console first. */
export const SIGNIN_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

/** The largest image accepted: a re-encoded square, not a photograph. */
export const AVATAR_MAX_BYTES = 512 * 1024;

/**
 * How many pictures one account may put up in an hour.
 *
 * Twenty. Choosing a picture is trying a crop, looking at it and trying
 * another, and twenty is one every three minutes for an hour of that. What an
 * account can hold on the disk is bounded apart from this, by its having one
 * picture; this bounds what holding it costs, which is a write of up to
 * {@link AVATAR_MAX_BYTES} and a removal each time: 10 MiB an hour at most.
 */
export const AVATAR_CHANGES_PER_HOUR = 20;

const HOUR_MS = 60 * 60 * 1000;

const TYPES: Readonly<Record<string, string>> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/** The only shape of name this module writes, and so the only one it will remove. */
const PICTURE_NAME = /^[0-9a-f]{64}\.(png|jpg|webp)$/;

/**
 * When each account last put up a picture, within the hour. Held in memory: a
 * restart forgets it, which costs one more hour's allowance and nothing else.
 * An entry is at most {@link AVATAR_CHANGES_PER_HOUR} numbers and there is one
 * for each account that has ever changed its picture, so it grows with the
 * accounts and not with what they send.
 */
const changes = new Map<string, number[]>();

/**
 * Whether an account may put up another picture now, counting it if so. A
 * refusal says how long until the oldest of the hour's pictures is an hour old,
 * and is not itself counted: asking again does not put the hour off.
 */
export function allowAvatarChange(accountId: string, now: number): { allowed: true } | { allowed: false; seconds: number } {
  const recent = (changes.get(accountId) ?? []).filter((at) => at > now - HOUR_MS);
  changes.set(accountId, recent);
  const oldest = recent[0];
  if (oldest !== undefined && recent.length >= AVATAR_CHANGES_PER_HOUR) {
    return { allowed: false, seconds: Math.max(1, Math.ceil((oldest + HOUR_MS - now) / 1000)) };
  }
  recent.push(now);
  return { allowed: true };
}

/**
 * One change to the pictures under a storage root at a time.
 *
 * A file is named by what is in it, so two accounts with one picture have one
 * file, and it is removed when the last of them stops naming it. Were writing a
 * file, naming it and removing its predecessor free to interleave, one account
 * could remove a file that another had just written again and was about to
 * name. So the three are one step, and the steps wait their turn.
 */
const turns = new Map<string, Promise<void>>();

function inTurn<T>(service: TeamService, work: () => Promise<T>): Promise<T> {
  const done = (turns.get(service.root) ?? Promise.resolve()).then(work);
  // The next waits for this one to end, however it ends: its failure is its own caller's.
  const ended = done.then(
    () => undefined,
    () => undefined,
  );
  turns.set(service.root, ended);
  void ended.then(() => {
    if (turns.get(service.root) === ended) {
      turns.delete(service.root);
    }
  });
  return done;
}

/**
 * Remove a picture's file if nothing names it any more.
 *
 * The name comes out of the database and is joined to a path here, so it is
 * held to the shape this module writes before it is. A file that cannot be
 * removed is left: the change that orphaned it is already made, and what is
 * left costs its size and answers nobody, since only a named file is served.
 */
async function forget(directory: string, name: string | undefined, named: (name: string) => boolean): Promise<void> {
  if (name === undefined || !PICTURE_NAME.test(name) || named(name)) {
    return;
  }
  await rm(join(directory, name), { force: true }).catch(() => undefined);
}

/** What the bytes are, by their first few, or undefined for anything else. */
export function imageKind(bytes: Buffer): "png" | "jpg" | "webp" | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") {
    return "webp";
  }
  return undefined;
}

function avatarsDir(service: TeamService): string {
  return join(service.root, "avatars");
}

/** Name an account's picture, or clear it with `null`, and remove the file it had if no account has it now. */
async function setAvatar(service: TeamService, userId: string, name: string | null): Promise<void> {
  // Read here and not taken from whoever was identified: this is inside a turn, and that was before it.
  const before = service.database.prepare("SELECT avatar FROM users WHERE id = ?").get(userId) as { avatar: string | null } | undefined;
  service.database.prepare("UPDATE users SET avatar = ? WHERE id = ?").run(name, userId);
  await forget(
    avatarsDir(service),
    before?.avatar ?? undefined,
    (file) => service.database.prepare("SELECT 1 FROM users WHERE avatar = ? LIMIT 1").get(file) !== undefined,
  );
}

function caller(service: TeamService, request: IncomingMessage): UserRecord | undefined {
  const header = request.headers["authorization"];
  if (header !== undefined) {
    const identified = identifyCaller(service.database, service.keys, service.config, Array.isArray(header) ? header[0] : header);
    return identified.kind === "identified" ? identified.user : undefined;
  }
  const identified = identifyWebSession(service.database, webSessionCookie(request.headers.cookie));
  return identified.kind === "identified" ? identified.user : undefined;
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    if (bytes > limit) {
      // Drained rather than left: a client still sending would otherwise never
      // read the refusal.
      request.resume();
      return undefined;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Answer a request if it is one of these, and say whether it was. */
export function serveAvatars(service: TeamService, request: IncomingMessage, response: ServerResponse, path: string): boolean {
  if (path === LOGO_PATH) {
    answering(service, response, changeLogo(service, request, response));
    return true;
  }
  if (path.startsWith(LOGO_SERVE_PREFIX)) {
    answering(service, response, serveLogo(service, request, response, path.slice(LOGO_SERVE_PREFIX.length)));
    return true;
  }
  if (path === SIGNIN_IMAGE_PATH) {
    answering(service, response, changeSigninImage(service, request, response));
    return true;
  }
  if (path.startsWith(SIGNIN_IMAGE_SERVE_PREFIX)) {
    answering(service, response, serveSigninImage(service, request, response, path.slice(SIGNIN_IMAGE_SERVE_PREFIX.length)));
    return true;
  }
  if (path === AVATAR_PATH) {
    answering(service, response, change(service, request, response));
    return true;
  }
  if (path.startsWith(SERVE_PREFIX)) {
    answering(service, response, serve(service, request, response, path.slice(SERVE_PREFIX.length)));
    return true;
  }
  return false;
}

async function change(service: TeamService, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== "PUT" && request.method !== "DELETE") {
    response.writeHead(405, { allow: "PUT, DELETE" }).end();
    return;
  }
  if (!sameOrigin(request)) {
    refuse(response, 403, "that request came from somewhere else");
    return;
  }
  // The console's cookie only: this is a page's action, and a bearer has
  // `account.profile.update` and the console for it.
  const identified = identifyWebSession(service.database, webSessionCookie(request.headers.cookie));
  if (identified.kind !== "identified") {
    refuse(response, 401, "sign in to change your picture");
    return;
  }
  const user = identified.user;
  if (accountPolicy(service.database, user.id).policy.lockAvatar === true) {
    refuse(response, 403, FIXED_BY_ADMIN);
    request.resume();
    return;
  }
  if (request.method === "DELETE") {
    await inTurn(service, () => setAvatar(service, user.id, null));
    sendJson(response, 200, {});
    return;
  }
  const declared = Number(request.headers["content-length"] ?? "0");
  if (declared > AVATAR_MAX_BYTES) {
    response.setHeader("connection", "close");
    refuse(response, 413, "that picture is larger than an avatar may be");
    request.resume();
    return;
  }
  const bytes = await readBody(request, AVATAR_MAX_BYTES);
  if (bytes === undefined) {
    refuse(response, 413, "that picture is larger than an avatar may be");
    return;
  }
  const kind = imageKind(bytes);
  if (kind === undefined) {
    refuse(response, 415, "an avatar has to be a PNG, JPEG or WebP image");
    return;
  }
  // Counted here, after everything that refuses a picture for what it is: only one that would be
  // kept is one of the hour's.
  const allowed = allowAvatarChange(user.id, Date.now());
  if (!allowed.allowed) {
    response.setHeader("retry-after", String(allowed.seconds));
    refuse(response, 429, "you have changed your picture as often as this server takes in an hour; try again later");
    return;
  }
  const name = `${createHash("sha256").update(bytes).digest("hex")}.${kind}`;
  await inTurn(service, async () => {
    await mkdir(avatarsDir(service), { recursive: true });
    await writeFile(join(avatarsDir(service), name), bytes);
    await setAvatar(service, user.id, name);
  });
  sendJson(response, 200, { avatarUrl: `${SERVE_PREFIX}${encodeURIComponent(user.username)}/${name}` });
}

async function serve(service: TeamService, request: IncomingMessage, response: ServerResponse, rest: string): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  if (caller(service, request) === undefined) {
    refuse(response, 401, "sign in to see this");
    return;
  }
  const [username, file] = rest.split("/").map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return "";
    }
  });
  const owner = username === undefined ? undefined : findUser(service.database, username);
  // Only the account's current picture, and only by its own name: nothing here
  // is a path anybody chose.
  if (owner?.avatar === undefined || file !== owner.avatar || !PICTURE_NAME.test(file)) {
    refuse(response, 404, "there is no such picture");
    return;
  }
  const bytes = await readFile(join(avatarsDir(service), file)).catch(() => undefined);
  if (bytes === undefined) {
    refuse(response, 404, "there is no such picture");
    return;
  }
  response.writeHead(200, {
    "content-type": TYPES[file.split(".").pop() ?? ""] ?? "application/octet-stream",
    "content-length": bytes.length,
    "cache-control": "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cross-origin-resource-policy": "same-origin",
  });
  response.end(request.method === "HEAD" ? undefined : bytes);
}

/* ------------------------------------------------------------------ logo */

function brandDir(service: TeamService): string {
  return join(service.root, "brand");
}

/**
 * Remove a file under brand/ if neither the logo nor the sign-in picture is it.
 * Both are asked, because the two are kept in the one directory under the one
 * kind of name: a picture used as both is one file.
 */
async function forgetBrandFile(service: TeamService, name: string | undefined): Promise<void> {
  await forget(
    brandDir(service),
    name,
    (file) => storedBrand(service.database).logo === file || storedSigninLook(service.database).image === file,
  );
}

/**
 * The team's logo: uploaded by an operator from the console, served to anybody
 * — the sign-in page shows it before anybody has signed in. The same checks as
 * an avatar: an image by its magic number, small, content-addressed.
 */
async function changeLogo(service: TeamService, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== "PUT" && request.method !== "DELETE") {
    response.writeHead(405, { allow: "PUT, DELETE" }).end();
    return;
  }
  if (!sameOrigin(request)) {
    refuse(response, 403, "that request came from somewhere else");
    return;
  }
  const identified = identifyWebSession(service.database, webSessionCookie(request.headers.cookie));
  if (identified.kind !== "identified" || !isOperator(identified.user.groups)) {
    refuse(response, identified.kind === "identified" ? 403 : 401, "only an operator of this server may change its logo");
    return;
  }
  if (request.method === "DELETE") {
    await inTurn(service, async () => {
      const before = storedBrand(service.database).logo;
      setBrandLogo(service.database, null);
      await forgetBrandFile(service, before);
    });
    sendJson(response, 200, {});
    return;
  }
  const declared = Number(request.headers["content-length"] ?? "0");
  const bytes = declared > AVATAR_MAX_BYTES ? undefined : await readBody(request, AVATAR_MAX_BYTES);
  if (bytes === undefined) {
    response.setHeader("connection", "close");
    refuse(response, 413, "that logo is larger than this server keeps");
    request.resume();
    return;
  }
  const kind = imageKind(bytes);
  if (kind === undefined) {
    refuse(response, 415, "a logo has to be a PNG, JPEG or WebP image");
    return;
  }
  const name = `${createHash("sha256").update(bytes).digest("hex")}.${kind}`;
  await inTurn(service, async () => {
    await mkdir(brandDir(service), { recursive: true });
    await writeFile(join(brandDir(service), name), bytes);
    const before = storedBrand(service.database).logo;
    setBrandLogo(service.database, name);
    await forgetBrandFile(service, before);
  });
  sendJson(response, 200, { logoUrl: `${LOGO_SERVE_PREFIX}${name}` });
}

async function serveLogo(service: TeamService, request: IncomingMessage, response: ServerResponse, file: string): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  const current = storedBrand(service.database).logo;
  if (current === undefined || file !== current) {
    refuse(response, 404, "there is no such logo");
    return;
  }
  const bytes = await readFile(join(brandDir(service), file)).catch(() => undefined);
  if (bytes === undefined) {
    refuse(response, 404, "there is no such logo");
    return;
  }
  response.writeHead(200, {
    "content-type": TYPES[file.split(".").pop() ?? ""] ?? "application/octet-stream",
    "content-length": bytes.length,
    "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
  });
  response.end(request.method === "HEAD" ? undefined : bytes);
}

/* ------------------------------------------------------- sign-in picture */

/**
 * The picture on the sign-in page: the logo's rules, a larger allowance. Shown
 * to anybody, as the logo is - the page it is on is the one before signing in.
 */
async function changeSigninImage(service: TeamService, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== "PUT" && request.method !== "DELETE") {
    response.writeHead(405, { allow: "PUT, DELETE" }).end();
    return;
  }
  if (!sameOrigin(request)) {
    refuse(response, 403, "that request came from somewhere else");
    return;
  }
  const identified = identifyWebSession(service.database, webSessionCookie(request.headers.cookie));
  if (identified.kind !== "identified" || !isOperator(identified.user.groups)) {
    refuse(response, identified.kind === "identified" ? 403 : 401, "only an operator of this server may change its sign-in picture");
    return;
  }
  if (request.method === "DELETE") {
    await inTurn(service, async () => {
      const before = storedSigninLook(service.database).image;
      setSigninImage(service.database, null);
      await forgetBrandFile(service, before);
    });
    sendJson(response, 200, {});
    return;
  }
  const declared = Number(request.headers["content-length"] ?? "0");
  const bytes = declared > SIGNIN_IMAGE_MAX_BYTES ? undefined : await readBody(request, SIGNIN_IMAGE_MAX_BYTES);
  if (bytes === undefined) {
    response.setHeader("connection", "close");
    refuse(response, 413, "that picture is larger than this server keeps");
    request.resume();
    return;
  }
  const kind = imageKind(bytes);
  if (kind === undefined) {
    refuse(response, 415, "a sign-in picture has to be a PNG, JPEG or WebP image");
    return;
  }
  const name = `${createHash("sha256").update(bytes).digest("hex")}.${kind}`;
  await inTurn(service, async () => {
    await mkdir(brandDir(service), { recursive: true });
    await writeFile(join(brandDir(service), name), bytes);
    const before = storedSigninLook(service.database).image;
    setSigninImage(service.database, name);
    await forgetBrandFile(service, before);
  });
  sendJson(response, 200, { imageUrl: `${SIGNIN_IMAGE_SERVE_PREFIX}${name}` });
}

async function serveSigninImage(service: TeamService, request: IncomingMessage, response: ServerResponse, file: string): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  const current = storedSigninLook(service.database).image;
  if (current === undefined || file !== current) {
    refuse(response, 404, "there is no such picture");
    return;
  }
  const bytes = await readFile(join(brandDir(service), file)).catch(() => undefined);
  if (bytes === undefined) {
    refuse(response, 404, "there is no such picture");
    return;
  }
  response.writeHead(200, {
    "content-type": TYPES[file.split(".").pop() ?? ""] ?? "application/octet-stream",
    "content-length": bytes.length,
    "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
  });
  response.end(request.method === "HEAD" ? undefined : bytes);
}
