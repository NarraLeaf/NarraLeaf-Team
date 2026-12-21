/**
 * Turning somebody a directory or an identity provider vouched for into an
 * account here.
 *
 * Matched first by the provider's subject, once an account has signed in that
 * way. What may stand in for a subject the first time depends on who is
 * vouching, because it has to be something that party has actually checked:
 *
 *   - **An OpenID Connect provider** has checked an address only when the
 *     id_token says `email_verified` is true, so an account is found by its
 *     address then and never otherwise. It is never found by username.
 *     OpenID Connect Core (section 5.7) says as much: `sub` is the only claim
 *     that identifies somebody, `preferred_username` is whatever the person
 *     typed into their own profile, and an `email` nobody verified is the
 *     same. Matching on either would let anybody at the provider sign in here
 *     as an operator by naming one, with no password and no second step, and
 *     the link written below would keep them there.
 *   - **A directory** has just checked that person's password for that name,
 *     which is the whole of what a bind is, so its accounts are found by
 *     username.
 *
 * When none matches, an account is made only if `sso.oidc_create_accounts` is
 * on. A provider's `preferred_username` may name it, since a name that is
 * already somebody's is refused rather than taken over. It gets a random
 * password nobody knows, no groups, and none of the project memberships
 * `project.default_access` gives an account an operator makes, so it is a
 * member of nothing until somebody adds it.
 */
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { OIDC_CREATE, policySwitch } from "./policy.js";
import { defaultPasswordHasher } from "./passwords.js";
import {
  findUser,
  findUserById,
  insertUser,
  isLocked,
  normaliseUsername,
  prepareUser,
  type UserRecord,
} from "./users.js";

export interface ExternalIdentity {
  readonly provider: "oidc" | "ldap";
  /** The provider's stable id for the person; for LDAP, the username. */
  readonly subject: string;
  /**
   * What the provider calls the person. It finds an account only for a
   * directory; from an OpenID Connect provider it is a suggestion for the name
   * of an account that is about to be made.
   */
  readonly username?: string;
  readonly email?: string;
  /**
   * Whether the provider says it has checked that the person receives mail at
   * {@link email}. Absent is no: an address is used to find an account, and is
   * recorded on one that is made, only when this is true.
   */
  readonly emailVerified?: boolean;
  readonly displayName?: string;
}

/** A username this server accepts, made from whatever the provider called the person. */
export function usernameFrom(raw: string): string | undefined {
  const cleaned = normaliseUsername(raw)
    .replace(/@.*$/, "")
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 32);
  return /^[a-z0-9][a-z0-9._-]{1,31}$/.test(cleaned) ? cleaned : undefined;
}

function byEmail(database: DatabaseSync, email: string): UserRecord | undefined {
  const rows = database
    .prepare("SELECT id FROM users WHERE lower(email) = lower(?) LIMIT 2")
    .all(email);
  // Two accounts with one address is ambiguous, and an ambiguous match is no match.
  if (rows.length !== 1) return undefined;
  return findUserById(database, String(rows[0]?.["id"]));
}

export type ExternalOutcome =
  | { readonly kind: "matched"; readonly user: UserRecord; readonly created: boolean }
  | { readonly kind: "unknown" }
  /** An account that may not sign in: disabled, locked, or one that belongs to a machine. */
  | { readonly kind: "disabled" };

export async function externalAccount(
  database: DatabaseSync,
  identity: ExternalIdentity,
): Promise<ExternalOutcome> {
  const linked = database
    .prepare("SELECT user_id FROM sso_subjects WHERE provider = ? AND subject = ?")
    .get(identity.provider, identity.subject);
  let user = linked === undefined ? undefined : findUserById(database, String(linked["user_id"]));
  // An address the provider has verified, or nothing. Unverified, it is a
  // string the person chose, and is neither matched on nor written down.
  const email =
    identity.emailVerified === true && identity.email !== undefined && identity.email !== ""
      ? identity.email
      : undefined;
  if (user === undefined) {
    // The one thing each kind of provider has checked for itself; the header
    // of this file says why it is not the same thing for both.
    if (identity.provider === "ldap") {
      user = identity.username === undefined ? undefined : findUser(database, identity.username);
    } else if (email !== undefined) {
      user = byEmail(database, email);
    }
  }
  let created = false;
  if (user === undefined) {
    if (!policySwitch(database, OIDC_CREATE)) {
      return { kind: "unknown" };
    }
    // Only a name for the account, so an unverified address will do for it: a
    // name somebody already has is refused on the next line, not handed over.
    const username = usernameFrom(identity.username ?? identity.email ?? "");
    if (username === undefined || findUser(database, username) !== undefined) {
      return { kind: "unknown" };
    }
    const prepared = await prepareUser(defaultPasswordHasher(), {
      username,
      password: randomBytes(24).toString("base64url"),
      ...(identity.displayName === undefined ? {} : { displayName: identity.displayName.slice(0, 40) }),
      // Verified or left off. An address kept here is one a later sign-in is
      // matched by, so recording an unverified one would let somebody make the
      // account its real owner is then signed in to.
      ...(email === undefined ? {} : { email }),
    });
    // Without the memberships an operator-made account starts with: the header
    // of this file promises a member of nothing, and whoever a provider vouches
    // for is not somebody this server's operators picked.
    insertUser(database, prepared, { defaultProjectAccess: false });
    user = findUserById(database, prepared.id);
    created = true;
    if (user === undefined) return { kind: "unknown" };
  }
  // Locked is asked exactly as the password door asks it (`authenticate` in
  // ./users.ts): a lock is on the account's sign-ins, whoever put it there,
  // and a provider vouching for the person does not take it off.
  if (user.disabledAt !== undefined || user.isServiceAccount || isLocked(user)) {
    return { kind: "disabled" };
  }
  database
    .prepare("INSERT OR IGNORE INTO sso_subjects (provider, subject, user_id) VALUES (?, ?, ?)")
    .run(identity.provider, identity.subject, user.id);
  return { kind: "matched", user, created };
}
