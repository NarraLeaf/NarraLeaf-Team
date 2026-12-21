/**
 * Clearing away what uploads left behind when the process that was taking them
 * stopped.
 *
 * Three places hold a file only while a request is in progress, and remove it
 * when the request ends however it ends: a project package and the directory it
 * is unpacked into (`imports/`), and the `.part` a build or a picture is written
 * as before it is given its name. A process that is killed ends no requests, so
 * what was there stays, a package at up to eight gibibytes, and nothing looked
 * for it again. No request can be in progress when a server starts, so at that
 * moment all of it is nobody's.
 */
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

async function entries(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch {
    // Not there: a server that has never taken one of these.
    return [];
  }
}

/** Remove them, and answer how many things went. Says so once, when there were any. */
export async function sweepUploadLeftovers(root: string, log?: (line: string) => void): Promise<number> {
  let removed = 0;
  const take = async (path: string): Promise<void> => {
    try {
      await rm(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Held open by something, or not this account's to remove: it is tried again at the next start.
    }
  };

  const imports = join(root, "imports");
  for (const name of await entries(imports)) {
    await take(join(imports, name));
  }
  for (const kind of ["builds", "attachments"]) {
    for (const project of await entries(join(root, kind))) {
      for (const name of await entries(join(root, kind, project))) {
        if (name.endsWith(".part")) await take(join(root, kind, project, name));
      }
    }
  }
  if (removed > 0) {
    log?.(`team: cleared away ${removed} unfinished upload${removed === 1 ? "" : "s"} left by a server that stopped while taking them`);
  }
  return removed;
}
