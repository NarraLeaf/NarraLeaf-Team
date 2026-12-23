/**
 * What people are called. The server says who did something by username, which
 * is what one signs in and is mentioned by; a page shows the name they go by.
 * Kept for the whole console and read once, when it connects.
 */
import type { TeamConnection } from "./socket";

const names = new Map<string, string>();

/** Read everybody's name; answers once they are known, for the caller to draw again. */
export async function learnNames(connection: TeamConnection): Promise<void> {
  const answer = await connection.call<{ members: { username: string; displayName: string }[] }>("members.list");
  names.clear();
  for (const member of answer.members) if (member.displayName !== "") names.set(member.username, member.displayName);
}

/** The name an account goes by, or its username while that is all there is. */
export function nameOf(username: string): string {
  return names.get(username) ?? username;
}
