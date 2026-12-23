// A version saved in Studio, and the history the same Studio asks for next.
//
// The version goes into the repository from the project authority's working
// copy; the history is read out of another checkout, the reader's, which is
// brought up to date once a minute. Studio asks for the history when it is told
// of the version and again when its save is answered, milliseconds apart, and
// then not until the project next changes. So this drives `up` itself, over the
// session Studio opens, and asks when Studio does.
//
// Skipped unless NLTEAM_TEST_LORESERVER_ROOT names a directory it may write to,
// as the other integration tests are.
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TeamSessionClient } from "../src/client/session.js";
import { identityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { defaultPasswordHasher } from "../src/identity/passwords.js";
import { mintToken } from "../src/identity/tokens.js";
import { createUser, PROJECT_CREATOR_ROLE } from "../src/identity/users.js";
import { waitForHealth } from "../src/loreserver/health.js";
import { TEAM_METHODS } from "../src/team/protocol.js";
import { ensureCertificates } from "../src/tls/authority.js";
import { up } from "../src/up.js";
import { KERNEL_VERSION } from "../studio-kernel/vendor/kernel.js";

const configuredRoot = process.env["NLTEAM_TEST_LORESERVER_ROOT"] ?? "";
/** Away from the defaults and from the other integration tests' pairs. */
const PORTS = { dataPort: 41517, healthPort: 41519 };
const IDENTITY = { dataPort: PORTS.dataPort, teamPort: 41521, authTlsPort: 41523, authOrigin: "127.0.0.1:41523" };

interface HistoryPage {
  readonly revisions: ReadonlyArray<{ readonly id: string }>;
}

describe.skipIf(configuredRoot === "")("a version saved in Studio", () => {
  const stop = new AbortController();
  let running: Promise<number> | undefined;
  let session: TeamSessionClient;
  let project = "";

  async function history(): Promise<readonly string[]> {
    const page = (await session.call(TEAM_METHODS.projectsHistory, { project, limit: 50 })) as HistoryPage;
    return page.revisions.map((revision) => revision.id);
  }

  async function edit(text: string): Promise<void> {
    const answer = await session.call(TEAM_METHODS.docIntent, {
      project,
      clientId: `edit-${text}`,
      document: { doc: "file", path: "editor/notes.json" },
      op: { op: "put-file", content: { encoding: "utf8", data: JSON.stringify({ text }) } },
    });
    expect(answer).toMatchObject({ kind: "effect" });
  }

  async function save(label: string): Promise<string> {
    const saved = (await session.call(TEAM_METHODS.docSnapshot, { project, label })) as { revision?: string };
    expect(saved.revision).toBeDefined();
    return saved.revision!;
  }

  beforeAll(async () => {
    await mkdir(configuredRoot, { recursive: true });
    const root = await mkdtemp(join(configuredRoot, "saved-"));
    const quiet = (): void => {};
    running = up({ root, ...PORTS, identity: true, updateCheck: false, overrides: IDENTITY, signal: stop.signal }, quiet, quiet);
    await waitForHealth(PORTS.healthPort, { timeoutMs: 60_000 });

    const database = await openMigratedDatabase(identityLayout(root).databasePath);
    let token: string;
    try {
      const ada = await createUser(database, defaultPasswordHasher(), {
        username: "ada",
        password: "a-password-nobody-signs-in-with",
        groups: [PROJECT_CREATOR_ROLE],
      });
      const keys = await KeyStore.open(identityLayout(root).keysDir);
      token = mintToken(ada, keys.signingKey, identityConfig(IDENTITY), { purpose: "sign-in" }).token;
    } finally {
      database.close();
    }
    const { authority } = await ensureCertificates(root);
    session = await TeamSessionClient.open({ address: IDENTITY.authOrigin, ca: authority.pem, token });

    // Retried, because the health endpoint answers before the gRPC listener is bound.
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const made = (await session.call(TEAM_METHODS.projectsCreate, { name: "harbour" })) as { project: { id: string } };
        project = made.project.id;
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    expect(await session.call(TEAM_METHODS.docHead, { project, kernel: KERNEL_VERSION })).toMatchObject({ compatible: true });
  }, 120_000);

  afterAll(async () => {
    session?.close();
    stop.abort();
    await running;
  }, 60_000);

  it("is in the history as soon as the save is answered", async () => {
    // The first is the project's first version, for which the reader has no checkout to bring up to date.
    for (const label of ["First", "Second", "Third", "Fourth"]) {
      await edit(label);
      const revision = await save(label);
      for (const revisions of await Promise.all([history(), history()])) {
        expect(revisions, label).toContain(revision);
      }
    }
  }, 120_000);
});
