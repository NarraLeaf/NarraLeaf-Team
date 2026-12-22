// Who this server says it is when it reaches a project's repository.
//
// The version control library keeps a session for every account Team has signed
// in as, and picks one itself for a call that names nobody. So the account has
// to travel with every way in, and it has to be the one the token beside it was
// minted for. What the library does with it is asserted against a real
// loreserver, in ./readerAccount.integration.test.ts.
import { describe, expect, it, vi } from "vitest";

import { identityConfig } from "../src/identity/config.js";
import { openMigratedDatabase } from "../src/identity/database.js";
import { KeyStore } from "../src/identity/keys.js";
import { identityLayout } from "../src/identity/layout.js";
import { defaultPasswordHasher } from "../src/identity/passwords.js";
import { decodeToken } from "../src/identity/tokens.js";
import { createUser } from "../src/identity/users.js";
import { removeProjectMember, setProjectMember } from "../src/projects/members.js";
import { ProjectReadings } from "../src/projects/refresh.js";
import { createProject, newProjectId } from "../src/projects/registry.js";
import { useTemporaryRoots } from "./temporary.js";

interface Asked {
  readonly read: string;
  readonly projectId: string;
  readonly identity?: string;
  readonly token?: string;
}

const asked = vi.hoisted((): Asked[] => []);

vi.mock("../src/projects/read.js", () => ({
  readProject: async (options: Omit<Asked, "read">) => {
    asked.push({ ...options, read: "project" });
    return { history: { revisions: 1, head: "a".repeat(64) }, file: { readable: false }, cloned: false };
  },
  readRevisionPage: async (options: Omit<Asked, "read">) => {
    asked.push({ ...options, read: "page" });
    return undefined;
  },
  openRevisionTree: async (options: Omit<Asked, "read">) => {
    asked.push({ ...options, read: "files" });
    return undefined;
  },
}));

const temporaryRoot = useTemporaryRoots("nlteam-reader-");

describe("the account a project's repository is reached as", () => {
  it("is named by every read and every save, and is the one the token is for", async () => {
    const root = await temporaryRoot();
    const database = await openMigratedDatabase(identityLayout(root).databasePath);
    await KeyStore.open(identityLayout(root).keysDir);
    const expected = new Map<string, string>();
    for (const username of ["ada", "bob"]) {
      const account = await createUser(database, defaultPasswordHasher(), {
        username,
        password: "a-password-nobody-signs-in-with",
      });
      const id = newProjectId();
      createProject(database, { id, name: `of-${username}`, description: "", createdBy: account.id });
      expected.set(id, account.id);
    }

    // And one whose maker is no longer in it, which is read as whoever is.
    const [ada, bob] = [...expected.values()] as [string, string];
    const handedOver = newProjectId();
    createProject(database, { id: handedOver, name: "handed-over", description: "", createdBy: ada });
    setProjectMember(database, { projectId: handedOver, userId: bob, role: "owner" });
    removeProjectMember(database, handedOver, ada);
    expected.set(handedOver, bob);

    let left = expected.size;
    let passed: () => void = () => {};
    const pass = new Promise<void>((resolve) => {
      passed = resolve;
    });
    const readings = new ProjectReadings({
      root,
      database,
      config: identityConfig({}),
      onChange: () => {
        left -= 1;
        if (left === 0) passed();
      },
    });
    try {
      readings.request();
      await pass;
      for (const [projectId, account] of expected) {
        await readings.revisions(projectId, { limit: 1, limitBytes: 1024 });
        await readings.revisionFiles(projectId, "head", async () => undefined);
        asked.push({ ...(await readings.workingCopyOptions(projectId))!, read: "save" });

        const calls = asked.filter((call) => call.projectId === projectId);
        // The page twice: once for the timeline as the pass finds a new head,
        // and once for the person who asked.
        expect(calls.map((call) => call.read)).toEqual(["project", "page", "page", "files", "save"]);
        for (const call of calls) {
          expect(call.identity, call.read).toBe(account);
          if (call.read !== "page") {
            expect((decodeToken(call.token!).claims as { sub?: string }).sub, call.read).toBe(account);
          }
        }
      }
    } finally {
      readings.stop();
      database.close();
    }
  });
});
