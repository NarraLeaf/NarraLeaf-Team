/**
 * Builds, pictures beside comments, and share links: who may do what with
 * each, what the HTTP routes hand over, and what a share link never shows.
 */
import { createHash } from "node:crypto";
import type { ReadStream, WriteStream } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildsDir, deleteAttachment, deleteBuild, listBuilds, recordAttachment, recordBuild, updateBuild, cleanFileName, BuildRefusal } from "../src/collab/builds.js";
import { createShare, listShares, recordShareRead, revokeShare, SHARE_AUDIT_MINUTES, shareByToken, shareShows, ShareRefusal } from "../src/collab/shares.js";
import { identityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { ScryptPasswordHasher, type ScryptParameters } from "../src/identity/passwords.js";
import { REQUIRE_TWO_FACTOR, setPolicy } from "../src/identity/policy.js";
import { setCollaboration } from "../src/identity/settings.js";
import { mintToken } from "../src/identity/tokens.js";
import { beginTotp, confirmTotp, totpCode } from "../src/identity/totp.js";
import { createUser, requireUser } from "../src/identity/users.js";
import { removeProjectMember, setProjectMember } from "../src/projects/members.js";
import type { RevisionTree } from "../src/projects/read.js";
import { createProject, newProjectId } from "../src/projects/registry.js";
import type { TeamService } from "../src/team/service.js";
import { webHandler } from "../src/web/router.js";
import { useTemporaryRoots } from "./temporary.js";

/**
 * The disk as the upload routes reach it, with a way for a test to stand in the way: every write
 * stream they open is shown to `onWrite`, and every read stream is kept in `reads`.
 */
const disk = vi.hoisted(() => ({
  onWrite: undefined as ((stream: WriteStream) => void) | undefined,
  reads: [] as ReadStream[],
}));

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    createWriteStream: (...parameters: Parameters<typeof actual.createWriteStream>) => {
      const stream = actual.createWriteStream(...parameters);
      disk.onWrite?.(stream);
      return stream;
    },
    createReadStream: (...parameters: Parameters<typeof actual.createReadStream>) => {
      const stream = actual.createReadStream(...parameters);
      disk.reads.push(stream);
      return stream;
    },
  };
});

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...parameters: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...parameters);
      const make = handle.createReadStream.bind(handle);
      handle.createReadStream = (...options: Parameters<typeof make>) => {
        const stream = make(...options);
        disk.reads.push(stream);
        return stream;
      };
      return handle;
    },
  };
});

const temporaryRoot = useTemporaryRoots("nlteam-builds-");
const CHEAP: ScryptParameters = { cost: 2 ** 12, blockSize: 8, parallelism: 1, keyLength: 32 };
const hasher = new ScryptPasswordHasher(CHEAP);
const REVISION = "abcdef0123456789";

const servers: Server[] = [];
const databases: DatabaseSync[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const db of databases.splice(0)) db.close();
  disk.onWrite = undefined;
});

const FILES: Record<string, string> = {
  "editor/story/index.json": "{}",
  "editor/story/main.json": "MAIN",
  "editor/story/side.json": "SIDE",
  "assets/content/ab/cd/ef01": "PNGBYTES",
  "notes/secret.txt": "SECRET",
};

class FakeReadings {
  get(): undefined {
    return undefined;
  }
  async revisionFiles<T>(_projectId: string, revision: string, use: (tree: RevisionTree) => Promise<T>): Promise<T | undefined> {
    return use({
      revision: revision === "head" ? REVISION : revision,
      files: Object.entries(FILES).map(([path, text]) => ({ path, size: text.length, hash: `h-${text}` })),
      read: (path) => Promise.resolve(FILES[path] === undefined ? undefined : Buffer.from(FILES[path] ?? "")),
      close: () => Promise.resolve(),
    });
  }
}

async function team() {
  const root = await temporaryRoot();
  const layout = identityLayout(root);
  const database = await openMigratedDatabase(layout.databasePath);
  databases.push(database);
  const keys = await KeyStore.open(layout.keysDir);
  const config = identityConfig({});
  const service: TeamService = { database, keys, config, root, dataPort: 1, healthPort: 1, readings: new FakeReadings() };
  for (const username of ["ada", "eve", "vic", "out"]) {
    await createUser(database, hasher, { username, password: "a password nobody guesses" });
  }
  const project = createProject(database, { id: newProjectId(), name: "harbour", createdBy: requireUser(database, "ada").id });
  removeProjectMember(database, project.id, requireUser(database, "out").id);
  setProjectMember(database, { projectId: project.id, userId: requireUser(database, "eve").id, role: "editor" });
  setProjectMember(database, { projectId: project.id, userId: requireUser(database, "vic").id, role: "viewer" });
  const user = (name: string) => requireUser(database, name);
  return { root, database, keys, config, service, project, user };
}

async function serve() {
  const made = await team();
  const published: { topic: string; payload: unknown }[] = [];
  const server = createServer(
    webHandler(() => ({}) as never, { console: { service: made.service, publish: (topic, payload) => published.push({ topic, payload }) } }),
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const tokenFor = (name: string) => mintToken(made.user(name), made.keys.signingKey, made.config, {}).token;
  const call = (method: string, path: string, options: { token?: string; body?: Buffer | string; headers?: Record<string, string> } = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const headers: Record<string, string> = { ...options.headers };
      if (options.token !== undefined) headers["authorization"] = `Bearer ${options.token}`;
      const request = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString() }));
      });
      request.on("error", reject);
      request.end(options.body);
    });
  return { ...made, port, call, tokenFor, published };
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

/** Wait for something that happens a moment after a socket is let go of. */
async function eventually(what: () => boolean | Promise<boolean>, within = 3000): Promise<boolean> {
  const until = Date.now() + within;
  while (Date.now() < until) {
    if (await what()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return what();
}

describe("a build on its way to or from the disk", () => {
  const partials = async (root: string, projectId: string) => (await readdir(buildsDir(root, projectId)).catch(() => [] as string[])).filter((name) => name.endsWith(".part"));

  it("leaves nothing behind when whoever is uploading it goes away part-way", async () => {
    const t = await serve();
    const socket = connect(t.port, "127.0.0.1");
    socket.on("error", () => {});
    socket.write(
      `PUT /api/team/v1/projects/${t.project.id}/builds?file=g.zip HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${t.tokenFor("eve")}\r\ncontent-length: 4000000\r\n\r\n`,
    );
    socket.write(Buffer.alloc(256 * 1024, 7));
    expect(await eventually(async () => (await partials(t.root, t.project.id)).length === 1)).toBe(true);
    socket.destroy();
    // A quarter of a megabyte a time, for as long as anybody cared to do it, was disk nobody counted.
    expect(await eventually(async () => (await partials(t.root, t.project.id)).length === 0)).toBe(true);
    expect(listBuilds(t.database, t.user("ada"), t.project.id)).toEqual([]);
  });

  it("answers, and goes on running, when the disk will not take it", async () => {
    const t = await serve();
    // The disk fills after the first write: the stream fails as a full disk makes it fail.
    disk.onWrite = (stream) => {
      const write = stream.write.bind(stream) as (...parameters: unknown[]) => boolean;
      let writes = 0;
      (stream as unknown as { write: (...parameters: unknown[]) => boolean }).write = (...parameters) => {
        const took = write(...parameters);
        if ((writes += 1) === 1) setImmediate(() => stream.destroy(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })));
        return took;
      };
    };
    const refused = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/builds?file=g.zip`, { token: t.tokenFor("eve"), body: Buffer.alloc(2 * 1024 * 1024, 7) });
    expect(refused.status).toBe(507);
    expect(refused.body).toMatch(/no room/);
    expect(await partials(t.root, t.project.id)).toEqual([]);
    expect(listBuilds(t.database, t.user("ada"), t.project.id)).toEqual([]);
    // The same server, the next moment.
    disk.onWrite = undefined;
    expect((await t.call("PUT", `/api/team/v1/projects/${t.project.id}/builds?file=g.zip`, { token: t.tokenFor("eve"), body: "a build" })).status).toBe(200);
  });

  it("lets go of the file when whoever is downloading it goes away part-way", async () => {
    const t = await serve();
    await mkdir(buildsDir(t.root, t.project.id), { recursive: true });
    await writeFile(`${buildsDir(t.root, t.project.id)}/big`, Buffer.alloc(48 * 1024 * 1024, 7));
    recordBuild(t.database, { id: "big", projectId: t.project.id, name: "big", file: "g.zip", size: 48 * 1024 * 1024, sha256: "s", uploadedBy: t.user("eve").id });
    disk.reads.length = 0;
    const socket = connect(t.port, "127.0.0.1");
    socket.on("error", () => {});
    socket.write(`GET /api/team/v1/projects/${t.project.id}/builds/big HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${t.tokenFor("vic")}\r\n\r\n`);
    await new Promise<void>((resolve) => socket.once("data", () => resolve()));
    expect(disk.reads).toHaveLength(1);
    expect(disk.reads[0]?.destroyed).toBe(false);
    socket.destroy();
    // An open file a download walked away from, for every download walked away from.
    expect(await eventually(() => disk.reads[0]?.destroyed === true)).toBe(true);
    // A file that has gone is said to have gone.
    await deleteBuild(t.database, t.root, t.user("ada"), "big");
    expect((await t.call("GET", `/api/team/v1/projects/${t.project.id}/builds/big`, { token: t.tokenFor("vic") })).status).toBe(404);
  });
});

describe("the builds store", () => {
  it("makes a project's first build the one to play, and moves that mark when asked", async () => {
    const { database, project, user } = await team();
    const base = { projectId: project.id, file: "game.zip", size: 3, sha256: "x".repeat(64), uploadedBy: user("eve").id };
    const first = recordBuild(database, { ...base, id: "b1", name: "one" }, 1);
    expect(first.latest).toBe(true);
    const second = recordBuild(database, { ...base, id: "b2", name: "two" }, 2);
    expect(second.latest).toBe(false);
    recordBuild(database, { ...base, id: "b3", name: "three", latest: true }, 3);
    const listed = listBuilds(database, user("vic"), project.id);
    expect(listed.map((build) => [build.id, build.latest])).toEqual([
      ["b3", true],
      ["b2", false],
      ["b1", false],
    ]);
    const moved = updateBuild(database, user("ada"), "b1", { latest: true });
    expect(moved.build.latest).toBe(true);
    expect(moved.unset?.id).toBe("b3");
    expect(moved.unset?.latest).toBe(false);
  });

  it("lets owners and editors change a build, a viewer not, and an outsider not even see it", async () => {
    const { database, project, user } = await team();
    recordBuild(database, { id: "b1", projectId: project.id, name: "one", file: "g.zip", size: 1, sha256: "s", uploadedBy: user("eve").id });
    expect(() => updateBuild(database, user("vic"), "b1", { name: "mine" })).toThrow(BuildRefusal);
    expect(() => updateBuild(database, user("out"), "b1", { name: "mine" })).toThrow(/no build/);
    expect(() => updateBuild(database, user("eve"), "b1", { name: "  " })).toThrow(/needs a name/);
    expect(updateBuild(database, user("eve"), "b1", { name: "renamed", note: "fixed" }).build).toMatchObject({ name: "renamed", note: "fixed" });
  });

  it("removes a build for its uploader or an owner, not another editor", async () => {
    const { root, database, project, user } = await team();
    setProjectMember(database, { projectId: project.id, userId: user("out").id, role: "editor" });
    recordBuild(database, { id: "b1", projectId: project.id, name: "one", file: "g.zip", size: 1, sha256: "s", uploadedBy: user("eve").id });
    await expect(deleteBuild(database, root, user("out"), "b1")).rejects.toThrow(/whoever uploaded/);
    await expect(deleteBuild(database, root, user("eve"), "b1")).resolves.toMatchObject({ id: "b1" });
    expect(listBuilds(database, user("ada"), project.id)).toEqual([]);
  });

  it("is not removed by whoever uploaded it once they may no longer upload one", async () => {
    const { root, database, project, user } = await team();
    recordBuild(database, { id: "b1", projectId: project.id, name: "one", file: "g.zip", size: 1, sha256: "s", uploadedBy: user("eve").id });
    for (const role of ["viewer", "reviewer"]) {
      setProjectMember(database, { projectId: project.id, userId: user("eve").id, role });
      await expect(deleteBuild(database, root, user("eve"), "b1")).rejects.toThrow(/whoever uploaded/);
    }
    expect(listBuilds(database, user("ada"), project.id).map((build) => build.id)).toEqual(["b1"]);
    setProjectMember(database, { projectId: project.id, userId: user("eve").id, role: "editor" });
    await expect(deleteBuild(database, root, user("eve"), "b1")).resolves.toMatchObject({ id: "b1" });
  });

  it("lets somebody take their own picture away while they can still see the project, as they may their own comment", async () => {
    const { root, database, project, user } = await team();
    const picture = recordAttachment(database, { projectId: project.id, type: "png", size: 40, uploadedBy: user("eve").id });
    setProjectMember(database, { projectId: project.id, userId: user("eve").id, role: "viewer" });
    await expect(deleteAttachment(database, root, user("vic"), picture.id)).rejects.toThrow(/whoever put it there/);
    await expect(deleteAttachment(database, root, user("eve"), picture.id)).resolves.toMatchObject({ id: picture.id });
    const again = recordAttachment(database, { projectId: project.id, type: "png", size: 40, uploadedBy: user("eve").id });
    removeProjectMember(database, project.id, user("eve").id);
    await expect(deleteAttachment(database, root, user("eve"), again.id)).rejects.toThrow(/no picture/);
  });

  it("keeps file names safe to put in a header", () => {
    expect(cleanFileName('ga"me\r\n/../x.zip', "build")).toBe("game..x.zip");
    expect(cleanFileName("  ", "build")).toBe("build");
  });
});

describe("the share links store", () => {
  it("lets only owners make, list and take back links, and keeps only the token's hash", async () => {
    const { database, project, user } = await team();
    expect(() => createShare(database, user("eve"), { projectId: project.id })).toThrow(ShareRefusal);
    expect(() => listShares(database, user("eve"), project.id)).toThrow(/owners/);
    const { share, token } = createShare(database, user("ada"), { projectId: project.id, label: "proofs", allowComments: true, days: 7 }, 1000);
    expect(share).toMatchObject({ label: "proofs", scope: "project", revision: "head", allowComments: true, expiresAt: 1000 + 7 * 86_400_000 });
    const stored = database.prepare("SELECT token_hash FROM share_links WHERE id = ?").get(share.id) as { token_hash: string };
    expect(stored.token_hash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(stored.token_hash).not.toContain(token);
    expect(shareByToken(database, token, 2000)?.id).toBe(share.id);
    expect(shareByToken(database, token, share.expiresAt!)).toBeUndefined();
    expect(shareByToken(database, "not-a-token-at-all-zz")).toBeUndefined();
    expect(() => revokeShare(database, user("eve"), share.id)).toThrow(/owners/);
    revokeShare(database, user("ada"), share.id);
    expect(shareByToken(database, token, 2000)).toBeUndefined();
  });

  it("refuses a path that climbs out, a bad revision, and an expiry out of range", async () => {
    const { database, project, user } = await team();
    const ada = user("ada");
    expect(() => createShare(database, ada, { projectId: project.id, paths: ["../etc/passwd"] })).toThrow(/not a path/);
    expect(() => createShare(database, ada, { projectId: project.id, paths: [] })).toThrow(/show something/);
    expect(() => createShare(database, ada, { projectId: project.id, revision: "../x" })).toThrow(/revision/);
    expect(() => createShare(database, ada, { projectId: project.id, days: 0 })).toThrow(/days/);
    expect(() => createShare(database, ada, { projectId: project.id, days: 366 })).toThrow(/days/);
  });

  it("shows exactly the listed paths, and everything under one ending in a slash", async () => {
    const { database, project, user } = await team();
    const { share } = createShare(database, user("ada"), { projectId: project.id, scope: "story:main", paths: ["editor/story/main.json", "assets/content/"] });
    expect(shareShows(share, "editor/story/main.json")).toBe(true);
    expect(shareShows(share, "assets/content/ab/cd/ef01")).toBe(true);
    expect(shareShows(share, "editor/story/side.json")).toBe(false);
    expect(shareShows(share, "editor/story/main.json.bak")).toBe(false);
  });
});

describe("the build routes", () => {
  it("takes a build from an editor, keeps its checksum, and hands the same bytes back", async () => {
    const t = await serve();
    const bytes = Buffer.from("a playable build");
    const sent = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/builds?name=Demo&file=demo.zip&platform=windows`, {
      token: t.tokenFor("eve"),
      body: bytes,
      headers: { "content-type": "application/octet-stream" },
    });
    expect(sent.status).toBe(200);
    const answer = JSON.parse(sent.body) as { build: { id: string; sha256: string; size: number; latest: boolean; uploadedBy: string } };
    expect(answer.build).toMatchObject({ size: bytes.length, latest: true, uploadedBy: "eve", sha256: createHash("sha256").update(bytes).digest("hex") });
    expect(t.published.some((event) => event.topic === `project:${t.project.id}/builds`)).toBe(true);

    const got = await t.call("GET", `/api/team/v1/projects/${t.project.id}/builds/${answer.build.id}`, { token: t.tokenFor("vic") });
    expect(got.status).toBe(200);
    expect(got.body).toBe("a playable build");
    expect(got.headers["x-team-sha256"]).toBe(answer.build.sha256);
    expect(String(got.headers["content-disposition"])).toContain("demo.zip");
  });

  it("refuses a viewer's upload, an outsider's download, and nobody's at all", async () => {
    const t = await serve();
    const viewer = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/builds?name=x&file=x.zip`, { token: t.tokenFor("vic"), body: "x" });
    expect(viewer.status).toBe(403);
    const outsider = await t.call("GET", `/api/team/v1/projects/${t.project.id}/builds/nothing`, { token: t.tokenFor("out") });
    expect(outsider.status).toBe(404);
    const nobody = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/builds?name=x&file=x.zip`, { body: "x" });
    expect(nobody.status).toBe(401);
  });
});

describe("the picture routes", () => {
  it("keeps a PNG from a member who may comment and refuses what is not a picture", async () => {
    const t = await serve();
    const kept = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/attachments`, { token: t.tokenFor("eve"), body: PNG });
    expect(kept.status).toBe(200);
    const answer = JSON.parse(kept.body) as { attachment: { id: string; type: string }; url: string };
    expect(answer.attachment.type).toBe("png");
    const shown = await t.call("GET", answer.url, { token: t.tokenFor("vic") });
    expect(shown.status).toBe(200);
    expect(shown.headers["content-type"]).toBe("image/png");
    expect(shown.headers["content-security-policy"]).toContain("sandbox");

    const svg = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/attachments`, { token: t.tokenFor("eve"), body: "<svg onload=alert(1)>" });
    expect(svg.status).toBe(415);
    const viewer = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/attachments`, { token: t.tokenFor("vic"), body: PNG });
    expect(viewer.status).toBe(403);
  });
});

describe("what the socket's gate asks, asked on these routes too", () => {
  it("holds an account that has to add a second step, and has not, to adding it", async () => {
    const t = await serve();
    recordBuild(t.database, { id: "b1", projectId: t.project.id, name: "one", file: "g.zip", size: 1, sha256: "s", uploadedBy: t.user("eve").id });
    const picture = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/attachments`, { token: t.tokenFor("eve"), body: PNG });
    const pictureUrl = (JSON.parse(picture.body) as { url: string }).url;
    setPolicy(t.database, REQUIRE_TWO_FACTOR, "on");

    const eve = { token: t.tokenFor("eve") };
    const refused = [
      await t.call("GET", `/api/team/v1/projects/${t.project.id}/builds/b1`, eve),
      await t.call("PUT", `/api/team/v1/projects/${t.project.id}/builds?name=x&file=x.zip`, { ...eve, body: "bytes" }),
      await t.call("GET", pictureUrl, eve),
      await t.call("PUT", `/api/team/v1/projects/${t.project.id}/attachments`, { ...eve, body: PNG }),
      await t.call("PUT", `/api/team/v1/projects/${t.project.id}/package`, { token: t.tokenFor("ada"), body: "bytes" }),
      await t.call("POST", "/api/team/v1/projects/import", { token: t.tokenFor("ada"), body: "bytes" }),
    ];
    expect(refused.map((answer) => answer.status)).toEqual([403, 403, 403, 403, 403, 403]);
    for (const answer of refused) expect((JSON.parse(answer.body) as { error: string }).error).toMatch(/two-step sign-in is required/);
    expect(listBuilds(t.database, t.user("ada"), t.project.id).map((build) => build.id)).toEqual(["b1"]);
    expect(t.database.prepare("SELECT COUNT(*) AS n FROM attachments").get()).toEqual({ n: 1 });

    confirmTotp(t.database, t.user("eve").id, totpCode(beginTotp(t.database, t.user("eve").id)));
    expect((await t.call("GET", `/api/team/v1/projects/${t.project.id}/builds/b1`, eve)).status).not.toBe(403);
    expect((await t.call("PUT", `/api/team/v1/projects/${t.project.id}/builds?name=x&file=x.zip`, { ...eve, body: "bytes" })).status).toBe(200);
  });

  it("takes nothing into an archived project, and still hands over what it holds", async () => {
    const t = await serve();
    const kept = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/builds?name=Demo&file=demo.zip`, { token: t.tokenFor("eve"), body: "a build" });
    const buildId = (JSON.parse(kept.body) as { build: { id: string } }).build.id;
    const picture = await t.call("PUT", `/api/team/v1/projects/${t.project.id}/attachments`, { token: t.tokenFor("eve"), body: PNG });
    const pictureUrl = (JSON.parse(picture.body) as { url: string }).url;
    t.database.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(Date.now(), t.project.id);

    const refused = [
      await t.call("PUT", `/api/team/v1/projects/${t.project.id}/builds?name=x&file=x.zip`, { token: t.tokenFor("eve"), body: "bytes" }),
      await t.call("PUT", `/api/team/v1/projects/${t.project.id}/attachments`, { token: t.tokenFor("eve"), body: PNG }),
      await t.call("PUT", `/api/team/v1/projects/${t.project.id}/package`, { token: t.tokenFor("ada"), body: "bytes" }),
    ];
    expect(refused.map((answer) => answer.status)).toEqual([403, 403, 403]);
    for (const answer of refused) expect((JSON.parse(answer.body) as { error: string }).error).toBe("this project is archived; restore it to change anything in it");
    expect(listBuilds(t.database, t.user("ada"), t.project.id).map((build) => build.id)).toEqual([buildId]);
    expect(t.database.prepare("SELECT COUNT(*) AS n FROM attachments").get()).toEqual({ n: 1 });

    expect((await t.call("GET", `/api/team/v1/projects/${t.project.id}/builds/${buildId}`, { token: t.tokenFor("vic") })).body).toBe("a build");
    expect((await t.call("GET", pictureUrl, { token: t.tokenFor("vic") })).status).toBe(200);
  });
});

describe("a share link's routes", () => {
  it("opens for anybody with the token, shows only its paths, and always at its own revision", async () => {
    const t = await serve();
    const { token } = createShare(t.database, t.user("ada"), {
      projectId: t.project.id,
      scope: "story:main",
      revision: "1234567890abcdef",
      paths: ["editor/story/index.json", "editor/story/main.json", "assets/content/"],
      allowComments: true,
    });
    const view = await t.call("GET", `/api/team/v1/share/${token}`);
    expect(view.status).toBe(200);
    expect(JSON.parse(view.body)).toMatchObject({ projectName: "harbour", scope: "story:main", revision: "1234567890abcdef", allowComments: true });
    expect(view.body).not.toMatch(/\bada\b/);

    const tree = await t.call("GET", `/api/team/v1/share/${token}/tree/head`);
    expect(tree.status).toBe(200);
    const listed = JSON.parse(tree.body) as { revision: string; files: { path: string }[] };
    expect(listed.revision).toBe("1234567890abcdef");
    expect(listed.files.map((file) => file.path).sort()).toEqual(["assets/content/ab/cd/ef01", "editor/story/index.json", "editor/story/main.json"]);

    expect((await t.call("GET", `/api/team/v1/share/${token}/raw/head/editor/story/main.json`)).body).toBe("MAIN");
    expect((await t.call("GET", `/api/team/v1/share/${token}/raw/head/editor/story/side.json`)).status).toBe(404);
    expect((await t.call("GET", `/api/team/v1/share/${token}/raw/head/notes/secret.txt`)).status).toBe(404);
    expect((await t.call("GET", `/api/team/v1/share/not-a-real-token-here/tree/head`)).status).toBe(404);

    // Every read with the token is counted: the link opened, its files listed, three of them asked
    // for. It used to count the first of those and none of the reading that followed it.
    const counted = t.database.prepare("SELECT uses, last_used_at FROM share_links").get() as { uses: number; last_used_at: number | null };
    expect(counted.uses).toBe(5);
    expect(counted.last_used_at).not.toBeNull();
  });

  it("writes a link's reads in the audit log once in a while, however many there are", async () => {
    const t = await serve();
    const { share, token } = createShare(t.database, t.user("ada"), { projectId: t.project.id });
    const rows = () => (t.database.prepare("SELECT COUNT(*) AS n FROM decisions WHERE username = ?").get(`share:${share.id.slice(0, 8)}`) as { n: number }).n;
    // Whoever holds a token may read as often as they like, and the audit log holds two thousand
    // rows in all: a row a read was a way to push everything else out of it.
    for (let i = 0; i < 30; i += 1) await t.call("GET", `/api/team/v1/share/${token}`);
    await t.call("GET", `/api/team/v1/share/${token}/tree/head`);
    expect(rows()).toBe(1);
    expect((t.database.prepare("SELECT uses FROM share_links").get() as { uses: number }).uses).toBe(31);

    // The same from the store, where the clock can be moved.
    const later = Date.now() + SHARE_AUDIT_MINUTES * 60_000;
    expect(recordShareRead(t.database, share, later - 1000)).toBe(false);
    expect(recordShareRead(t.database, share, later + 1000)).toBe(true);
    expect(recordShareRead(t.database, share, later + 2000)).toBe(false);
    expect(rows()).toBe(2);
    expect((t.database.prepare("SELECT uses FROM share_links").get() as { uses: number }).uses).toBe(34);
  });

  it("takes a guest's note from this page only, on the shared story only, and never once the link is taken back", async () => {
    const t = await serve();
    const { share, token } = createShare(t.database, t.user("ada"), {
      projectId: t.project.id,
      scope: "story:main",
      paths: ["editor/story/main.json"],
      allowComments: true,
    });
    const origin = { origin: `http://127.0.0.1:${t.port}`, "content-type": "application/json" };
    const note = (body: unknown, headers: Record<string, string> = origin) =>
      t.call("POST", `/api/team/v1/share/${token}/comments`, { body: JSON.stringify(body), headers });

    expect((await note({ name: "Kim", body: "typo here" }, { "content-type": "application/json" })).status).toBe(403);
    expect((await note({ name: "Kim", body: "typo", document: "story:side" })).status).toBe(400);
    expect((await note({ name: "", body: "typo" })).status).toBe(400);

    const sent = await note({ name: "Kim:\u0007", body: "typo here", document: "story:main", element: "scene/line" });
    expect(sent.status).toBe(200);
    const id = (JSON.parse(sent.body) as { thread: string }).thread;
    const row = t.database.prepare("SELECT created_by, document, element FROM threads WHERE id = ?").get(id) as Record<string, unknown>;
    expect({ ...row }).toEqual({ created_by: "guest:Kim", document: "story:main", element: "scene/line" });
    expect(t.published.some((event) => event.topic === `project:${t.project.id}/threads`)).toBe(true);

    revokeShare(t.database, t.user("ada"), share.id);
    expect((await note({ name: "Kim", body: "again" })).status).toBe(404);
  });

  it("takes no note on a server that is closed to collaboration", async () => {
    const t = await serve();
    const { token } = createShare(t.database, t.user("ada"), { projectId: t.project.id, allowComments: true });
    const note = () =>
      t.call("POST", `/api/team/v1/share/${token}/comments`, {
        body: JSON.stringify({ name: "Kim", body: "hello" }),
        headers: { origin: `http://127.0.0.1:${t.port}`, "content-type": "application/json" },
      });
    // A note is a comment thread, and a closed server serves no comments to its own members.
    setCollaboration(t.database, "closed");
    const refused = await note();
    expect(refused.status).toBe(403);
    expect((JSON.parse(refused.body) as { error: string }).error).toMatch(/closed to collaboration/);
    expect(t.database.prepare("SELECT COUNT(*) AS n FROM threads").get()).toEqual({ n: 0 });
    // The link still reads: what it shows is the project's files, which a closed server keeps.
    expect((await t.call("GET", `/api/team/v1/share/${token}`)).status).toBe(200);
    setCollaboration(t.database, "open");
    expect((await note()).status).toBe(200);
  });

  it("takes no note into an archived project, and still reads from it", async () => {
    const t = await serve();
    const { token } = createShare(t.database, t.user("ada"), { projectId: t.project.id, allowComments: true });
    const note = () =>
      t.call("POST", `/api/team/v1/share/${token}/comments`, {
        body: JSON.stringify({ name: "Kim", body: "hello" }),
        headers: { origin: `http://127.0.0.1:${t.port}`, "content-type": "application/json" },
      });
    // Nothing is written into an archived project by its members; a guest is not more than they are.
    t.database.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(Date.now(), t.project.id);
    const refused = await note();
    expect(refused.status).toBe(403);
    expect((JSON.parse(refused.body) as { error: string }).error).toMatch(/archived/);
    expect(t.database.prepare("SELECT COUNT(*) AS n FROM threads").get()).toEqual({ n: 0 });
    expect((await t.call("GET", `/api/team/v1/share/${token}/tree/head`)).status).toBe(200);
    t.database.prepare("UPDATE projects SET archived_at = NULL WHERE id = ?").run(t.project.id);
    expect((await note()).status).toBe(200);
  });

  it("refuses a note on a link that takes none", async () => {
    const t = await serve();
    const { token } = createShare(t.database, t.user("ada"), { projectId: t.project.id });
    const sent = await t.call("POST", `/api/team/v1/share/${token}/comments`, {
      body: JSON.stringify({ name: "Kim", body: "hello" }),
      headers: { origin: `http://127.0.0.1:${t.port}`, "content-type": "application/json" },
    });
    expect(sent.status).toBe(403);
  });
});
