// Two accounts, a project each, and neither with any access to the other's.
//
// The version control library holds a session for both and Team reaches both
// repositories from one process, so a call that does not say who it is made as
// is made as whichever account the library picks. Where everybody is a member
// of everything nobody notices. Here loreserver asks Team whether ada may open
// bob's project, Team says no, and bob's project can be neither read nor saved.
//
// Skipped unless NLTEAM_TEST_LORESERVER_ROOT names a directory it may write to,
// as the other integration tests are.
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { identityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { defaultPasswordHasher } from "../src/identity/passwords.js";
import { mintToken } from "../src/identity/tokens.js";
import { createUser, PROJECT_CREATOR_ROLE, type UserRecord } from "../src/identity/users.js";
import { waitForHealth } from "../src/loreserver/health.js";
import { listProjectMembers, removeProjectMember } from "../src/projects/members.js";
import { readProject } from "../src/projects/read.js";
import { ProjectReadings } from "../src/projects/refresh.js";
import { createProject, newProjectId, resourceIdOf } from "../src/projects/registry.js";
import { loreserverUrl, repositoryCreate } from "../src/projects/repository.js";
import { commitSnapshot, type WorkingCopyOptions } from "../src/projects/workingCopy.js";
import { up } from "../src/up.js";

import type { DatabaseSync } from "node:sqlite";

const configuredRoot = process.env["NLTEAM_TEST_LORESERVER_ROOT"] ?? "";
/** Away from the defaults and from the other integration tests' pairs. */
const PORTS = { dataPort: 41507, healthPort: 41509 };
const IDENTITY = { dataPort: PORTS.dataPort, teamPort: 41511, authTlsPort: 41513, authOrigin: "127.0.0.1:41513" };

interface Owned {
  readonly id: string;
  readonly name: string;
  readonly owner: UserRecord;
}

describe.skipIf(configuredRoot === "")("projects whose owners cannot open each other's", () => {
  const stop = new AbortController();
  let running: Promise<number> | undefined;
  let database: DatabaseSync;
  let readings: ProjectReadings;
  let said = "";
  const projects: Owned[] = [];

  /** Every account Team was asked about for a project, and what it answered. */
  function checks(project: Owned): string[] {
    const line = new RegExp(`^auth: check (\\S+) ${resourceIdOf(project.id)}: (.*)$`, "gm");
    return [...new Set([...said.matchAll(line)].map((match) => `${match[1]} ${match[2]}`))];
  }

  async function reach(project: Owned): Promise<WorkingCopyOptions> {
    const options = await readings.workingCopyOptions(project.id);
    expect(options).toBeDefined();
    return options!;
  }

  beforeAll(async () => {
    await mkdir(configuredRoot, { recursive: true });
    const root = await mkdtemp(join(configuredRoot, "reader-"));
    const listen = (text: string): void => {
      said += text;
    };
    running = up({ root, ...PORTS, identity: true, updateCheck: false, overrides: IDENTITY, signal: stop.signal }, listen, listen);
    await waitForHealth(PORTS.healthPort, { timeoutMs: 60_000 });

    database = await openMigratedDatabase(identityLayout(root).databasePath);
    const keys = await KeyStore.open(identityLayout(root).keysDir);
    const config = identityConfig(IDENTITY);
    readings = new ProjectReadings({ root, database, config });

    for (const username of ["ada", "bob"]) {
      const owner = await createUser(database, defaultPasswordHasher(), {
        username,
        password: "a-password-nobody-signs-in-with",
        groups: [PROJECT_CREATOR_ROLE],
      });
      const project = { id: newProjectId(), name: `of-${username}`, owner };
      createProject(database, { id: project.id, name: project.name, description: "", createdBy: owner.id });
      const token = mintToken(owner, keys.signingKey, config, { purpose: "repository" }).token;
      // Retried, because the health endpoint answers before the gRPC listener is bound.
      const deadline = Date.now() + 30_000;
      for (;;) {
        try {
          await repositoryCreate({ url: loreserverUrl(PORTS.dataPort), token, id: project.id, name: project.name });
          break;
        } catch (error) {
          if (Date.now() > deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
      projects.push(project);
    }
    for (const project of projects) {
      for (const member of listProjectMembers(database, project.id)) {
        if (member.userId !== project.owner.id) {
          removeProjectMember(database, project.id, member.userId);
        }
      }
    }
  }, 120_000);

  afterAll(async () => {
    readings?.stop();
    database?.close();
    stop.abort();
    await running;
  }, 60_000);

  it("saves and reads each one as its own", async () => {
    for (const project of projects) {
      const files = new Map([["editor/presets/x.json", project.owner.username]]);
      expect((await commitSnapshot(await reach(project), files, "First")).revision).toBeDefined();
    }
    // Round twice, so that each is read after the library last signed in as the other.
    for (const project of [...projects, ...projects]) {
      const reading = await readProject(await reach(project));
      expect(reading.history).toMatchObject({ revisions: 1, lastBy: project.owner.id });

      const page = await readings.revisions(project.id, { limit: 10, limitBytes: 1 << 20 });
      expect(page?.revisions.map((revision) => revision.by)).toEqual([project.owner.id]);

      const text = await readings.revisionFiles(project.id, "head", (tree) => tree.read("editor/presets/x.json"));
      expect(text?.toString()).toBe(project.owner.username);
    }
    for (const project of projects) {
      expect(checks(project)).toEqual([`${project.owner.username} allowed`]);
    }
  }, 120_000);
});
