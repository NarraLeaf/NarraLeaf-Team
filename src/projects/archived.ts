/**
 * The archived rule, for a door that is not the socket.
 *
 * An archived project is read-only for everybody: what it holds may be read, and the only thing
 * done to it is bringing it back or removing it. The socket asks this of every call in `gateCall`
 * (src/team/session.ts), by the method's name. An upload is a request rather than a call and has
 * no method name to be judged by, so the routes that write ask here instead, and say the same
 * sentence: one rule refusing at two doors is not two sentences.
 */
import type { ProjectRecord } from "./registry.js";

/** Said to anybody changing an archived project, at whichever door they came in by. */
export const ARCHIVED_REFUSAL = "this project is archived; restore it to change anything in it";

/** The refusal for a write into this project, or undefined while it is not archived. */
export function archivedRefusal(project: Pick<ProjectRecord, "archivedAt">): string | undefined {
  return project.archivedAt === undefined ? undefined : ARCHIVED_REFUSAL;
}
