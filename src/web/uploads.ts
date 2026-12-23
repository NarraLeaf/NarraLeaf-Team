/**
 * Bytes that ride beside a project rather than inside it, and the one door a
 * guest walks through.
 *
 *     PUT    /api/team/v1/projects/{project}/builds?name=&file=&note=&revision=&platform=&latest=   upload a build
 *     GET    /api/team/v1/projects/{project}/builds/{id}                                            download it
 *     POST   /api/team/v1/projects/import                                                           validate and import a package as a new project
 *     PUT    /api/team/v1/projects/{project}/package                                                a Studio project package, as an empty project's first version
 *     PUT    /api/team/v1/projects/{project}/attachments                                            a picture for a comment
 *     GET    /api/team/v1/projects/{project}/attachments/{id}                                       that picture
 *
 *     GET    /api/team/v1/share/{token}                          what the link is (TeamShareView)
 *     GET    /api/team/v1/share/{token}/tree/{revision}          the files it shows
 *     GET    /api/team/v1/share/{token}/raw/{revision}/{path…}   one of them
 *     POST   /api/team/v1/share/{token}/comments                 a guest's note, where the link allows it
 *
 * Uploads are HTTP rather than calls because a call is held to 128 KB and a
 * build is hundreds of megabytes. A build is streamed to disk and hashed on the
 * way; nothing reads it whole into memory. Everything else about builds - the
 * list, renaming, which one to play, removing - is a call (src/team/methods/production.ts).
 *
 * Who is calling is asked what the socket asks (`gateCall` in src/team/session.ts): an account
 * that has to add a second step to its sign-in and has not does nothing here, and nothing is
 * written into an archived project.
 *
 * A share link answers to nobody signed in. It reads only what the link lists,
 * at the revision the link was frozen at, and every use of it is written to the
 * audit log and counted on the link.
 */
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, writeFile, readFile, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { finished, pipeline } from "node:stream/promises";

import { importMessage, recordActivity, recordImport } from "../collab/activity.js";
import {
  attachmentView,
  attachmentsDir,
  buildView,
  buildsDir,
  cleanFileName,
  findAttachment,
  findBuild,
  mayAttach,
  buildLimitBytes,
  mayUploadBuild,
  projectStorageBytes,
  storageRoom,
  recordAttachment,
  recordBuild,
} from "../collab/builds.js";
import { auditShare, recordShareRead, shareByToken, shareGuestView, shareShows, touchShare, type ShareRecord } from "../collab/shares.js";
import { emitWebhookEvent } from "../collab/webhooks.js";
import { createThread, threadView, nameResolver } from "../comments/store.js";
import { recordDecision } from "../identity/audit.js";
import { identifyCaller } from "../identity/bearer.js";
import type { UserRecord } from "../identity/users.js";
import { identifyWebSession, webSessionCookie } from "../identity/websessions.js";
import { importPackage } from "../projects/import.js";
import { collaborationOpen, judgeCollaboration } from "../team/collaboration.js";
import { mayCreateProjects } from "../team/methods/projects.js";
import { gateCall } from "../team/session.js";
import { archivedRefusal } from "../projects/archived.js";
import { maySeeProject, projectAudience, projectRole } from "../projects/members.js";
import { copyPackageFiles, readProjectPackage, ProjectPackageError, type ProjectPackage } from "../projects/package.js";
import { RepositoryNotEmptyError } from "../projects/workingCopy.js";
import { findProject } from "../projects/registry.js";
import {
  ATTACHMENT_MAX_BYTES,
  TEAM_METHODS,
  TOPIC_PROJECTS,
  COMMENT_BODY_LIMIT,
  projectBuildsTopic,
  projectThreadsTopic,
} from "../team/protocol.js";
import type { TeamService } from "../team/service.js";
import { imageKind } from "./avatars.js";
import { answerRevision, ENROL_FIRST, mustEnrolFirst } from "./files.js";
import { sameOrigin } from "./origin.js";
import { answering, refuse, sendJson } from "./studio.js";
import { Turns } from "./turns.js";

const PROJECTS = "/api/team/v1/projects/";
const SHARE = "/api/team/v1/share/";
const IMAGE_TYPES: Readonly<Record<string, string>> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/**
 * The largest project package taken. A package is a whole project, assets and all, and it is
 * streamed to disk and copied file by file, so this bounds disk rather than memory.
 */
export const PACKAGE_MAX_BYTES = 8 * 1024 * 1024 * 1024;

/** How many notes one link takes in an hour, so an open link is not a firehose. */
const GUEST_NOTES_PER_HOUR = 30;
const GUEST_NAME_LIMIT = 40;
/** Said when a project is at its storage quota. */
const FULL = "this project has used all the storage this server gives it; delete old builds or ask an admin for more";

export type Publish = (topic: string, payload: unknown, audience?: ReadonlySet<string>) => void;

/** The caller, by console cookie or bearer token; `"enrol"` for one held to adding a second step; or undefined. */
function caller(service: TeamService, request: IncomingMessage): { user: UserRecord; cookie: boolean } | "enrol" | undefined {
  const header = request.headers["authorization"];
  const identified =
    header !== undefined
      ? identifyCaller(service.database, service.keys, service.config, Array.isArray(header) ? header[0] : header)
      : identifyWebSession(service.database, webSessionCookie(request.headers.cookie));
  if (identified.kind !== "identified") return undefined;
  if (mustEnrolFirst(service, identified.user)) return "enrol";
  return { user: identified.user, cookie: header === undefined };
}

function decode(part: string | undefined): string | undefined {
  if (part === undefined) return undefined;
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

/** Answer a request if it is one of these, and say whether it was. */
export function serveUploads(service: TeamService, publish: Publish | undefined, request: IncomingMessage, response: ServerResponse, path: string): boolean {
  if (path.startsWith(SHARE)) {
    answering(service, response, share(service, publish, request, response, path.slice(SHARE.length).split("/")));
    return true;
  }
  if (!path.startsWith(PROJECTS)) return false;
  if (path === PROJECTS + "import") {
    answering(service, response, project(service, publish, request, response, "", "import", undefined));
    return true;
  }
  const [projectRef, kind, id, ...more] = path.slice(PROJECTS.length).split("/");
  if (projectRef === undefined || (kind !== "builds" && kind !== "attachments" && kind !== "package") || more.length > 0) return false;
  if (kind === "package" && id !== undefined && id !== "") return false;
  answering(service, response, project(service, publish, request, response, projectRef, kind, id === "" ? undefined : id));
  return true;
}

async function project(
  service: TeamService,
  publish: Publish | undefined,
  request: IncomingMessage,
  response: ServerResponse,
  projectRef: string,
  kind: "builds" | "attachments" | "package" | "import",
  id: string | undefined,
): Promise<void> {
  const write = id === undefined;
  const method = kind === "import" ? "POST" : "PUT";
  if (write ? request.method !== method : request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: write ? method : "GET, HEAD" }).end();
    request.resume();
    return;
  }
  const deny = (status: number, error: string) => kind === "import"
    ? sendJson(response, status, { error, cleanup: "not-created" })
    : refuse(response, status, error);
  const who = caller(service, request);
  if (who === undefined) {
    deny(401, "sign in to do that");
    request.resume();
    return;
  }
  if (who === "enrol") {
    deny(403, ENROL_FIRST);
    request.resume();
    return;
  }
  if (write && who.cookie && !sameOrigin(request)) {
    deny(403, "that request came from somewhere else");
    request.resume();
    return;
  }
  if (kind === "import") return uploadPackage(service, request, response, undefined, who.user, publish);
  const ref = decode(projectRef);
  const found = ref === undefined ? undefined : findProject(service.database, ref);
  if (found === undefined || !maySeeProject(service.database, found.id, who.user)) {
    refuse(response, 404, "there is no project of that id on this server");
    request.resume();
    return;
  }
  // Every write here is into the project; reading what an archived one holds goes on.
  const archived = write ? archivedRefusal(found) : undefined;
  if (archived !== undefined) {
    refuse(response, 403, archived);
    request.resume();
    return;
  }
  if (kind === "package") {
    await uploadPackage(service, request, response, found.id, who.user);
  } else if (kind === "builds") {
    if (write) await uploadBuild(service, publish, request, response, found.id, who.user);
    else await downloadBuild(service, request, response, found.id, decode(id) ?? "");
  } else if (write) {
    await uploadAttachment(service, request, response, found.id, who.user);
  } else {
    await servePicture(service, request, response, found.id, decode(id) ?? "");
  }
}

/* --------------------------------------------------------------- package */

/**
 * How many packages may be arriving at once: four across the server, two from one account.
 *
 * Each is held on the server's disk in full, up to {@link PACKAGE_MAX_BYTES}, until its request
 * ends. Importing a project is something a person does once and waits for; two is the second
 * try somebody starts while the first is still going, which is answered by the name it holds.
 */
const PACKAGES_AT_ONCE = 4;
const PACKAGES_AT_ONCE_EACH = 2;
const packageTurns = new Turns(PACKAGES_AT_ONCE, PACKAGES_AT_ONCE_EACH);

/** Stream and validate before reserving a new project. Only an existing
 * project's owner can use PUT, which never participates in cleanup. */
async function uploadPackage(
  service: TeamService,
  request: IncomingMessage,
  response: ServerResponse,
  projectId: string | undefined,
  user: UserRecord,
  publish?: Publish,
): Promise<void> {
  const reject = (status: number, error: string) => projectId === undefined
    ? sendJson(response, status, { error, cleanup: "not-created" })
    : refuse(response, status, error);
  const allowed = () => {
    const again = caller(service, request);
    const current = again === undefined || again === "enrol" ? undefined : again.user;
    const method = { name: TEAM_METHODS.projectsCreate, capability: "session" } as const;
    return current?.id === user.id && mayCreateProjects({ options: service, user: current }) &&
      judgeCollaboration(service.database, current, method).kind === "allowed" &&
      gateCall(service.database, current, undefined, method.name, {}) === undefined;
  };
  const name = request.headers["x-project-name"];
  const encoded = request.headers["x-project-description"] ?? "";
  const description = typeof encoded === "string" ? decode(encoded) : undefined;
  if (projectId === undefined && !allowed()) {
    reject(403, "this account cannot create projects");
    request.resume();
    return;
  }
  if (projectId !== undefined && projectRole(service.database, projectId, user) !== "owner") {
    reject(403, "only an owner of this project puts a project package into it");
    request.resume();
    return;
  }
  const authorities = service.authorities;
  if (authorities === undefined) {
    reject(501, "this server does not take project packages");
    request.resume();
    return;
  }
  const declared = Number(request.headers["content-length"] ?? "0");
  if (declared > PACKAGE_MAX_BYTES) {
    response.setHeader("connection", "close");
    reject(413, "that package is larger than this server takes");
    request.resume();
    return;
  }

  const done = packageTurns.take(user.id);
  if (done === undefined) {
    response.setHeader("retry-after", "30");
    response.setHeader("connection", "close");
    reject(429, "this server is taking as many project packages as it does at once; try again when one has finished");
    request.resume();
    return;
  }

  const dir = join(service.root, "imports");
  const partial = join(dir, `${randomUUID()}.nlspkg`);
  try {
    await mkdir(dir, { recursive: true });
    let size = 0;
    let tooLarge = false;
    const out = await open(partial, "wx");
    try {
      for await (const chunk of request) {
        const buffer = chunk as Buffer;
        size += buffer.length;
        if (size > PACKAGE_MAX_BYTES) {
          tooLarge = true;
          request.resume();
          break;
        }
        await out.writeFile(buffer);
      }
    } finally {
      await out.close();
    }
    if (tooLarge || size === 0) {
      reject(tooLarge ? 413 : 400, tooLarge ? "that package is larger than this server takes" : "that package has nothing in it");
      return;
    }

    let read: ProjectPackage;
    try {
      read = await readProjectPackage(partial);
    } catch (error) {
      if (error instanceof ProjectPackageError) {
        reject(400, error.message);
        return;
      }
      throw error;
    }

    if (projectId === undefined) {
      if (typeof name !== "string" || description === undefined || description.length > 4096) {
        reject(400, "supply a project name and a valid description");
        return;
      }
      if (!allowed()) {
        reject(403, "this account cannot create projects");
        return;
      }
      const { status, ...result } = await importPackage(service, user, name, description, partial, read, allowed);
      if (result.projectId) {
        publish?.(TOPIC_PROJECTS, { kind: "project-created", project: result.projectId }, projectAudience(service.database, result.projectId));
      }
      sendJson(response, status, { ...result, leftOut: read.leftOut });
      return;
    }

    let seeded: { revision?: string; changed: readonly string[] };
    try {
      seeded = await authorities.seed(
        projectId,
        (place) => copyPackageFiles(partial, read.files, place),
        importMessage(read.projectName),
        user.username,
      );
    } catch (error) {
      if (error instanceof RepositoryNotEmptyError) {
        refuse(response, 409, "this project already holds a version; a project package goes only into a project that is still empty");
        return;
      }
      if (error instanceof ProjectPackageError) {
        refuse(response, 400, error.message);
        return;
      }
      throw error;
    }
    recordImport(service.database, projectId, user.id, seeded.revision, read.projectName);
    service.log?.(`team: ${user.username} imported a project package into ${projectId} (${seeded.changed.length} files)`);
    sendJson(response, 200, {
      ...(seeded.revision === undefined ? {} : { revision: seeded.revision }),
      files: seeded.changed.length,
      leftOut: read.leftOut,
    });
  } finally {
    // Given back before anything is waited for. The answer has just been written, and whoever
    // reads it may ask again at once: a turn still held while the file is being removed would
    // refuse the retry of somebody who did nothing but wait for their answer.
    done();
    await rm(partial, { force: true }).catch(() => undefined);
  }
}

/* ---------------------------------------------------------------- builds */

async function uploadBuild(
  service: TeamService,
  publish: Publish | undefined,
  request: IncomingMessage,
  response: ServerResponse,
  projectId: string,
  user: UserRecord,
): Promise<void> {
  if (!mayUploadBuild(service.database, projectId, user)) {
    refuse(response, 403, "only owners and editors upload a project's builds");
    request.resume();
    return;
  }
  const declared = Number(request.headers["content-length"] ?? "0");
  const limit = buildLimitBytes(service.database);
  const room = storageRoom(service.database, projectId);
  if (declared > limit) {
    response.setHeader("connection", "close");
    refuse(response, 413, "that build is larger than this server keeps");
    request.resume();
    return;
  }
  if (declared > room || room === 0) {
    response.setHeader("connection", "close");
    refuse(response, 507, FULL);
    request.resume();
    return;
  }
  const query = new URL(request.url ?? "/", "http://team.invalid").searchParams;
  const file = cleanFileName(query.get("file") ?? undefined, "build.zip");
  const name = (query.get("name") ?? "").trim().slice(0, 120) || file;
  const note = (query.get("note") ?? "").trim().slice(0, 2000);
  const revision = (query.get("revision") ?? "").trim();
  const platform = (query.get("platform") ?? "").trim().slice(0, 40);
  if (revision !== "" && !/^[A-Za-z0-9]{8,128}$/.test(revision)) {
    refuse(response, 400, "that is not a revision id");
    request.resume();
    return;
  }

  const id = randomUUID();
  const dir = buildsDir(service.root, projectId);
  await mkdir(dir, { recursive: true });
  const partial = join(dir, `${id}.part`);
  const hash = createHash("sha256");
  let size = 0;
  let tooLarge = false;
  const out = createWriteStream(partial);
  // Listened to from the moment it exists. A stream that fails with nobody listening is an
  // uncaught exception, and that ends the process: a disk that filled during one member's upload
  // took the server down for everybody.
  let diskFailure: Error | undefined;
  out.on("error", (error) => {
    diskFailure ??= error;
  });
  let gone = false;
  try {
    for await (const chunk of request) {
      // Past the limit, or with the disk refusing: the rest is read and dropped, so that the
      // answer can still be sent down the connection it is arriving on.
      if (tooLarge || diskFailure !== undefined) continue;
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > limit || size > room) {
        tooLarge = true;
        continue;
      }
      hash.update(buffer);
      // `once` gives up waiting when the stream fails, where a bare listener for `drain` would
      // have waited for ever.
      if (!out.write(buffer)) await once(out, "drain").catch(() => undefined);
    }
  } catch {
    // Whoever was sending it went away. There is nobody to answer.
    gone = true;
  }
  out.end();
  await finished(out).catch(() => undefined);
  if (gone || diskFailure !== undefined || tooLarge || size === 0) {
    // Every way of not keeping it takes the part-written file away: an upload abandoned half-way
    // used to leave its half behind, under a name nothing counted or cleaned up.
    await rm(partial, { force: true }).catch(() => undefined);
    if (gone) {
      response.destroy();
    } else if (diskFailure !== undefined) {
      service.log?.(`team: a build upload to ${projectId} could not be written: ${diskFailure.message}`);
      const full = (diskFailure as NodeJS.ErrnoException).code === "ENOSPC";
      refuse(response, full ? 507 : 500, full ? "this server has no room left on its disk for that build" : "this server could not store that build");
    } else if (tooLarge && size > room && size <= limit) {
      refuse(response, 507, FULL);
    } else {
      refuse(response, tooLarge ? 413 : 400, tooLarge ? "that build is larger than this server keeps" : "that build has nothing in it");
    }
    return;
  }
  let build;
  try {
    await rename(partial, join(dir, id));
    build = recordBuild(service.database, {
      id,
      projectId,
      name,
      ...(note === "" ? {} : { note }),
      ...(revision === "" ? {} : { revision }),
      ...(platform === "" ? {} : { platform }),
      file,
      size,
      sha256: hash.digest("hex"),
      uploadedBy: user.id,
      latest: query.get("latest") === "1" || query.get("latest") === "true",
    });
  } catch (error) {
    // Neither name is left holding bytes no row accounts for.
    await rm(partial, { force: true }).catch(() => undefined);
    await rm(join(dir, id), { force: true }).catch(() => undefined);
    throw error;
  }
  const view = buildView(service.database, build);
  if (build.latest) {
    // The others stopped being the one to play; a reader redraws them from the list.
    for (const other of service.database.prepare("SELECT id FROM builds WHERE project_id = ? AND id != ?").all(projectId, id) as Array<{ id: string }>) {
      const record = findBuild(service.database, other.id);
      if (record !== undefined) publish?.(projectBuildsTopic(projectId), { kind: "build-set", build: buildView(service.database, record) });
    }
  }
  publish?.(projectBuildsTopic(projectId), { kind: "build-set", build: view });
  recordActivity(service.database, { accountId: user.id, projectId, kind: "build", ref: `build:${id}`, summary: name });
  emitWebhookEvent(service.database, { type: "build", projectId, actor: user.username, ref: id, summary: `${user.username} uploaded a build: ${name}` });
  service.log?.(`team: ${user.username} uploaded build ${name} (${size} bytes) to ${projectId}`);
  sendJson(response, 200, { build: view, storageBytes: projectStorageBytes(service.database, projectId) });
}

async function downloadBuild(service: TeamService, request: IncomingMessage, response: ServerResponse, projectId: string, id: string): Promise<void> {
  const build = findBuild(service.database, id);
  if (build === undefined || build.projectId !== projectId) {
    refuse(response, 404, "there is no build of that id");
    return;
  }
  const path = join(buildsDir(service.root, projectId), build.id);
  // Opened first and measured through what was opened, so the file whose size is promised is the
  // file that is sent: measured by name and opened afterwards, one removed in between was an
  // answer already begun with nothing to finish it.
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch {
    refuse(response, 404, "that build's file is no longer on this server");
    return;
  }
  try {
    const info = await handle.stat();
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": info.size,
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(build.file)}`,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "x-team-sha256": build.sha256,
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    // `pipeline` rather than `pipe`: when the reader goes away it closes the file, where `pipe`
    // left it open and this call waiting for an end that never came, once for every download
    // somebody walked away from.
    await pipeline(handle.createReadStream(), response);
  } catch (error) {
    // The reader went away, or the disk failed part-way. The status has gone out already, so
    // the only honest end is to stop: a body shorter than its length is an error at the far end.
    if (!response.destroyed && !response.writableEnded) {
      service.log?.(`team: a build download from ${projectId} stopped part-way: ${error instanceof Error ? error.message : String(error)}`);
    }
    response.destroy();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/* --------------------------------------------------------------- pictures */

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    if (bytes > limit) {
      request.resume();
      return undefined;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function uploadAttachment(service: TeamService, request: IncomingMessage, response: ServerResponse, projectId: string, user: UserRecord): Promise<void> {
  if (!mayAttach(service.database, projectId, user)) {
    refuse(response, 403, "a viewer does not put pictures beside comments");
    request.resume();
    return;
  }
  const declared = Number(request.headers["content-length"] ?? "0");
  const bytes = declared > ATTACHMENT_MAX_BYTES ? undefined : await readBody(request, ATTACHMENT_MAX_BYTES);
  if (bytes === undefined) {
    response.setHeader("connection", "close");
    refuse(response, 413, "that picture is larger than this server keeps");
    request.resume();
    return;
  }
  if (bytes.length > storageRoom(service.database, projectId)) {
    refuse(response, 507, FULL);
    return;
  }
  const type = imageKind(bytes);
  if (type === undefined) {
    refuse(response, 415, "a picture has to be a PNG, JPEG or WebP image");
    return;
  }
  const attachment = recordAttachment(service.database, { projectId, type, size: bytes.length, uploadedBy: user.id });
  await mkdir(attachmentsDir(service.root, projectId), { recursive: true });
  await writeFile(join(attachmentsDir(service.root, projectId), `${attachment.id}.${type}`), bytes);
  sendJson(response, 200, { attachment: attachmentView(service.database, attachment), url: `${PROJECTS}${projectId}/attachments/${attachment.id}` });
}

async function servePicture(service: TeamService, request: IncomingMessage, response: ServerResponse, projectId: string, id: string): Promise<void> {
  const attachment = findAttachment(service.database, id);
  if (attachment === undefined || attachment.projectId !== projectId) {
    refuse(response, 404, "there is no such picture");
    return;
  }
  const bytes = await readFile(join(attachmentsDir(service.root, projectId), `${attachment.id}.${attachment.type}`)).catch(() => undefined);
  if (bytes === undefined) {
    refuse(response, 404, "there is no such picture");
    return;
  }
  response.writeHead(200, {
    "content-type": IMAGE_TYPES[attachment.type] ?? "application/octet-stream",
    "content-length": bytes.length,
    "cache-control": "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cross-origin-resource-policy": "same-origin",
  });
  response.end(request.method === "HEAD" ? undefined : bytes);
}

/* ------------------------------------------------------------ share links */

const guestNotes = new Map<string, number[]>();

function allowGuestNote(shareId: string, now: number): boolean {
  const recent = (guestNotes.get(shareId) ?? []).filter((at) => at > now - 60 * 60 * 1000);
  if (recent.length >= GUEST_NOTES_PER_HOUR) {
    guestNotes.set(shareId, recent);
    return false;
  }
  recent.push(now);
  guestNotes.set(shareId, recent);
  return true;
}

/**
 * Write down something a guest did through a link. For what a guest *writes*, which has a pace of
 * its own; a read is counted on the link and goes through `recordShareRead`, which writes here
 * only once in a while.
 */
function audit(service: TeamService, share: ShareRecord, allowed: boolean, detail: string): void {
  recordDecision(service.database, { username: `share:${share.id.slice(0, 8)}`, resource: `project:${share.projectId}`, allowed, detail });
}

async function share(service: TeamService, publish: Publish | undefined, request: IncomingMessage, response: ServerResponse, parts: string[]): Promise<void> {
  const [rawToken, kind, revision, ...rest] = parts;
  const token = decode(rawToken) ?? "";
  const found = shareByToken(service.database, token);
  if (found === undefined) {
    refuse(response, 404, "this link does not open anything, or no longer does");
    request.resume();
    return;
  }
  if (kind === undefined || kind === "") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" }).end();
      return;
    }
    recordShareRead(service.database, found);
    sendJson(response, 200, shareGuestView(service.database, found));
    return;
  }
  if (kind === "comments") {
    await guestComment(service, publish, request, response, found);
    return;
  }
  if ((kind !== "tree" && kind !== "raw") || revision === undefined) {
    refuse(response, 404, "there is nothing at that address");
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD" }).end();
    return;
  }
  const filePath = rest.map((part) => decode(part) ?? "\0").join("/");
  // Listing the files and fetching one are the reading; opening the link is only the door. Each
  // is counted, whatever it goes on to be answered with, so the owners see how much a link is used.
  recordShareRead(service.database, found);
  // The revision asked for is not the caller's to choose: a link shows what it was frozen at.
  await answerRevision(service, request, response, {
    projectId: found.projectId,
    kind,
    revision: found.revision,
    filePath,
    shows: (path) => shareShows(found, path),
  });
}

async function guestComment(service: TeamService, publish: Publish | undefined, request: IncomingMessage, response: ServerResponse, found: ShareRecord): Promise<void> {
  if (request.method !== "POST") {
    response.writeHead(405, { allow: "POST" }).end();
    request.resume();
    return;
  }
  if (!sameOrigin(request)) {
    refuse(response, 403, "that request came from somewhere else");
    request.resume();
    return;
  }
  // A note is a comment thread. A server closed to collaboration serves no comments to its own
  // members (`judgeCollaboration`, asked of every call on the socket), and this door was not
  // asked: a guest went on writing threads into a server whose operators had turned them off.
  // The same setting is read here, by the function that reads it there.
  if (!collaborationOpen(service.database)) {
    refuse(response, 403, "this server is closed to collaboration, so this link takes no notes");
    request.resume();
    return;
  }
  // Nor into an archived project, which takes nothing from its own members until it is restored.
  const project = findProject(service.database, found.projectId);
  if (project === undefined || archivedRefusal(project) !== undefined) {
    refuse(response, 403, "this project is archived, so this link takes no notes");
    request.resume();
    return;
  }
  if (!found.allowComments) {
    auditShare(service.database, found, false, "a guest note on a link that takes none");
    refuse(response, 403, "this link does not take notes");
    request.resume();
    return;
  }
  const body = await readBody(request, COMMENT_BODY_LIMIT + 2048);
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(body?.toString("utf8") ?? "") as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    parsed = value as Record<string, unknown>;
  } catch {
    refuse(response, 400, "that is not a note this server can read");
    return;
  }
  const name = typeof parsed["name"] === "string" ? [...parsed["name"]].filter((char) => char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f && char !== ":").join("").trim().slice(0, GUEST_NAME_LIMIT) : "";
  const text = typeof parsed["body"] === "string" ? parsed["body"].trim() : "";
  const document = typeof parsed["document"] === "string" ? parsed["document"] : undefined;
  const element = typeof parsed["element"] === "string" ? parsed["element"].slice(0, 512) : undefined;
  if (name === "" || text === "" || Buffer.byteLength(text) > COMMENT_BODY_LIMIT) {
    refuse(response, 400, "a note needs your name and something to say");
    return;
  }
  // A note is put on a story by its anchor (`story:<id>`), which is the link's scope when it shows one story.
  if (document !== undefined && (document.length > 512 || (document !== found.scope && !shareShows(found, document)))) {
    refuse(response, 400, "this link does not show that document");
    return;
  }
  const now = Date.now();
  if (!allowGuestNote(found.id, now)) {
    refuse(response, 429, "this link has taken all the notes it takes for now; try again later");
    return;
  }
  const created = createThread(service.database, {
    projectId: found.projectId,
    anchor: {
      ...(document === undefined ? {} : { document }),
      ...(element === undefined ? {} : { element }),
      ...(found.revision === "head" ? {} : { revision: found.revision }),
    },
    kind: "comment",
    createdBy: `guest:${name}`,
    body: text,
    now,
  });
  const thread = threadView(service.database, created.thread, nameResolver(service.database));
  publish?.(projectThreadsTopic(found.projectId), { kind: "thread-created", thread });
  recordActivity(service.database, { actorLabel: `${name}（访客）`, projectId: found.projectId, kind: "thread", ref: created.thread.id, summary: text });
  emitWebhookEvent(service.database, {
    type: "thread",
    projectId: found.projectId,
    actor: `guest:${name}`,
    ref: created.thread.id,
    summary: `${name} (guest) commented: ${text.replace(/\s+/g, " ").slice(0, 200)}`,
  });
  touchShare(service.database, found.id, now);
  audit(service, found, true, `a guest note from ${name}`);
  sendJson(response, 200, { thread: created.thread.id });
}
