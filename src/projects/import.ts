import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { importMessage, recordImport } from "../collab/activity.js";
import { GrpcCallError } from "../grpc/client.js";
import { GRPC_INVALID_ARGUMENT, GRPC_PERMISSION_DENIED } from "../grpc/status.js";
import { inTransaction } from "../identity/database.js";
import { mintToken } from "../identity/tokens.js";
import type { UserRecord } from "../identity/users.js";
import { mintingConfig, type TeamService } from "../team/service.js";
import { heldBy } from "./create.js";
import { copyPackageFiles, type ProjectPackage } from "./package.js";
import {
  createProject, findProjectById, IMPORT_PREFIX, InvalidProjectNameError,
  newProjectId, ProjectNameTakenError,
} from "./registry.js";
import { loreserverUrl, repositoryCreate } from "./repository.js";
import { RepositoryNotEmptyError } from "./workingCopy.js";

const ALREADY_EXISTS = 6;

type ImportResult =
  | { status: 200; projectId: string; files: number; revision?: string }
  | { status: 400 | 403 | 409 | 500 | 502; error: string; cleanup: "not-created" | "cleaned" | "retained" | "unknown"; heldRepositoryId?: string; projectId?: string };

/** Only a validated upload can reserve a fresh name. The ticket never leaves Team. */
export async function importPackage(
  service: TeamService, user: UserRecord, name: string, description: string,
  source: string, read: ProjectPackage, stillAllowed: () => boolean,
): Promise<ImportResult> {
  const { database, authorities } = service;
  if (!authorities) throw new Error("project authorities are unavailable");
  const id = newProjectId();
  const ticket = IMPORT_PREFIX + randomUUID();
  const members = () => JSON.stringify(database.prepare(
    "SELECT * FROM project_members WHERE project_id = ? ORDER BY user_id",
  ).all(id));
  let initial: { createdAt: number; members: string };
  try {
    initial = inTransaction(database, () => {
      const row = createProject(database, { id, name, description, createdBy: user.id, clientId: ticket });
      return { createdAt: row.createdAt, members: members() };
    });
  } catch (error) {
    if (error instanceof InvalidProjectNameError || error instanceof ProjectNameTakenError) {
      return { status: error instanceof ProjectNameTakenError ? 409 : 400, error: error.message, cleanup: "not-created" };
    }
    throw error;
  }

  const release = () => database.prepare("UPDATE projects SET client_id = NULL WHERE id = ? AND client_id = ?").run(id, ticket);
  // BEGIN IMMEDIATE covers both the emptiness check and the conditional
  // delete. Preserve even a comment, build or changed membership. Check all
  // project foreign keys so adding another cascading table is safe too.
  const rollback = () => inTransaction(database, () => {
    if (members() !== initial.members) return false;
    const children = database.prepare(`SELECT m.name, fk."from" AS column_name
      FROM sqlite_schema AS m, pragma_foreign_key_list(m.name) AS fk
      WHERE m.type = 'table' AND fk."table" = 'projects' AND m.name <> 'project_members'`).all();
    const quoted = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
    for (const { name: table, column_name: column } of children) {
      if (typeof table !== "string" || typeof column !== "string") return false;
      if (database.prepare(`SELECT 1 FROM ${quoted(table)} WHERE ${quoted(column)} = ? LIMIT 1`).get(id)) return false;
    }
    return database.prepare(`DELETE FROM projects
      WHERE id = ? AND name = ? AND created_by = ? AND client_id = ? AND description = ?
        AND created_at = ? AND archived_at IS NULL AND title IS NULL`)
      .run(id, name, user.id, ticket, description, initial.createdAt).changes === 1;
  });

  let stage: string | undefined;
  let phase: "local" | "creating" | "seeding" = "local";
  try {
    stage = await mkdtemp(join(dirname(source), "stage-"));
    const directory = stage;
    const paths = await copyPackageFiles(source, read.files, (path) => join(directory, path));
    if (!stillAllowed()) {
      return { status: 403, error: "project creation is no longer allowed", cleanup: rollback() ? "cleaned" : "retained" };
    }
    const token = mintToken(user, service.keys.signingKey, mintingConfig(service), { purpose: "repository" }).token;
    phase = "creating";
    const repository = await repositoryCreate({ url: loreserverUrl(service.dataPort), token, id, name, description });
    release();
    const project = findProjectById(database, id);
    if (repository.id !== id || repository.name !== name || project?.name !== name || project.createdBy !== user.id) {
      return { status: 502, error: "could not confirm the new repository", cleanup: "unknown" };
    }
    phase = "seeding";
    const seeded = await authorities.seed(id, async (place) => {
      for (const path of paths) {
        const target = place(path);
        await mkdir(dirname(target), { recursive: true });
        await rename(join(directory, path), target);
      }
      return paths;
    }, importMessage(read.projectName), user.username);
    recordImport(database, id, user.id, seeded.revision, read.projectName);
    return { status: 200, projectId: id, files: seeded.changed.length, ...(seeded.revision ? { revision: seeded.revision } : {}) };
  } catch (error) {
    const refusal = phase === "creating" && error instanceof GrpcCallError ? error : undefined;
    const conflict = refusal?.status === ALREADY_EXISTS;
    const held = conflict ? heldBy(refusal.statusMessage, id) : undefined;
    if (phase === "local" || held || refusal?.status === GRPC_INVALID_ARGUMENT || refusal?.status === GRPC_PERMISSION_DENIED) {
      const removed = rollback();
      if (removed && held && !database.prepare("SELECT 1 FROM projects WHERE id = ?").get(held)) {
        return { status: 409, error: "a repository already holds that name", cleanup: "not-created", heldRepositoryId: held };
      }
      const status = conflict ? 409 : refusal?.status === GRPC_PERMISSION_DENIED ? 403 : refusal ? 400 : 500;
      return { status, error: "could not prepare the new project", cleanup: removed ? "cleaned" : "retained" };
    }
    if (conflict) return { status: 409, projectId: id, error: "could not confirm which repository holds the name", cleanup: "unknown" };
    if (error instanceof RepositoryNotEmptyError) {
      return { status: 409, projectId: id, error: "this project already holds a version", cleanup: "retained" };
    }
    return { status: 502, projectId: id, error: "could not confirm the import", cleanup: "unknown" };
  } finally {
    release();
    if (stage) await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}
