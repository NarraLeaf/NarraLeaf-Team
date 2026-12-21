/**
 * Turning an `authorization: Bearer <jwt>` header into an account.
 *
 * loreserver does not tell Team who is calling. It forwards the header the
 * client sent it, unread, and asks what that caller may reach — so identifying
 * the caller is Team's job, from a token Team itself signed a few minutes
 * earlier.
 *
 * Three questions are answered here, and all of them have to be:
 *
 *   - Is the token one of ours, unaltered and not expired? That is
 *     {@link verifyToken}, which reads nothing but the token.
 *   - Is it a token for what it is being presented for? One minted for a
 *     repository's data connection, or for this server's own reader, is not a
 *     person signing in; see {@link IdentifyOptions.accept}.
 *   - Is the account it names still allowed anything? That needs the database:
 *     an account can be disabled, and its `token_epoch` can be bumped, after a
 *     token was signed and before it expires. Either makes the token worthless
 *     here without changing a byte of it.
 */
import type { DatabaseSync } from "node:sqlite";

import type { IdentityConfig } from "./config.js";
import type { KeyStore } from "./keys.js";
import {
  TOKEN_REFUSAL_REASONS,
  verifyToken,
  type TokenClaims,
  type TokenRefusal,
  type TokenUse,
  type VerifyOptions,
} from "./tokens.js";
import { findUserById, type UserRecord } from "./users.js";
import { grantIsLive } from "./oauth.js";

/** Why a caller was not identified. */
export type CallerRefusal =
  | TokenRefusal
  /** No `authorization: Bearer` header arrived at all. */
  | "no-token"
  /** The token names an account that is no longer in the database. */
  | "unknown-account"
  | "disabled"
  /** The account's tokens were revoked after this one was signed. */
  | "stale-epoch"
  /** The device this token was issued to through the browser sign-in was signed out. */
  | "revoked-grant"
  /** A token for a repository's data connection, presented where a sign-in was asked for. */
  | "repository-token"
  /** A token this server's own reader signs in with, presented where a person's sign-in was asked for. */
  | "reader-token";

/** Who is calling, or why nobody is. */
export type CallerIdentification =
  | { readonly kind: "identified"; readonly user: UserRecord; readonly claims: TokenClaims }
  | { readonly kind: "refused"; readonly reason: CallerRefusal };

/** One sentence for each way identifying a caller can fail. */
const REFUSAL_REASONS: Readonly<Record<CallerRefusal, string>> = {
  ...TOKEN_REFUSAL_REASONS,
  "no-token": "the call carried no bearer token",
  "unknown-account": "the token names an account this server does not have",
  disabled: "the account is disabled",
  "stale-epoch": "the token was issued before the account's access was revoked",
  "revoked-grant": "the device this token was issued to has been signed out; sign in again",
  "repository-token": "the token is for a repository's data connection, not for signing in",
  "reader-token": "the token is this server's own, for reading a repository, and not for signing in",
};

/**
 * Say why a caller was refused, for the audit line.
 *
 * The distinctions are kept here, unlike a sign-in, which reports every failure
 * with one sentence. Nobody is enumerating accounts through this: the caller
 * already holds a signed token, and the only readers are the operator's log and
 * loreserver, which is told none of it.
 */
export function describeRefusal(reason: CallerRefusal): string {
  return REFUSAL_REASONS[reason];
}

/**
 * The token out of an `authorization` header, or undefined.
 *
 * The scheme is compared case-insensitively, as HTTP requires, and anything
 * that is not `Bearer` is treated as no token rather than as an error: it is
 * not a token this can use either way.
 */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const match = /^bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

/** Options a caller may vary per identification. */
export interface IdentifyOptions extends VerifyOptions {
  /**
   * The narrower kinds of token to take as well as a sign-in token.
   *
   * None unless asked for, because nearly everything that identifies a caller
   * is being signed in to by a person: the session's socket, every HTTP route
   * that takes a bearer. A repository token is minted to be presented to the
   * version-control server's data plane and lasts a quarter of an hour because
   * Team cannot take it back from there. Taken as a sign-in it opened a
   * session and exchanged into a token that lasts a month, so whoever read one
   * off the data plane had the account rather than fifteen minutes of one
   * repository. A reader's token is this server reading for itself, in the
   * name of a project's owner, and is no more that person signing in.
   *
   * The callers that name any are in src/projects/service.ts. The questions
   * the version-control server asks about a caller take both: it forwards
   * whatever that caller presented to it. The two exchanges take a reader's,
   * since exchanging is how the reader signs in, and never a repository's.
   */
  readonly accept?: readonly TokenUse[];
}

/** Identify the caller who presented `token`. */
export function identifyToken(
  database: DatabaseSync,
  keys: KeyStore,
  config: IdentityConfig,
  token: string | undefined,
  options: IdentifyOptions = {},
): CallerIdentification {
  if (token === undefined) {
    return { kind: "refused", reason: "no-token" };
  }

  const verification = verifyToken(token, keys, config, options);
  if (verification.kind === "refused") {
    return { kind: "refused", reason: verification.reason };
  }
  // Asked of the token before anything is asked of the account: it is a
  // statement about what was presented, true whoever it names.
  const use = verification.claims.use;
  if (use !== undefined && options.accept?.includes(use) !== true) {
    return { kind: "refused", reason: use === "repository" ? "repository-token" : "reader-token" };
  }

  const user = findUserById(database, verification.claims.sub);
  if (user === undefined) {
    return { kind: "refused", reason: "unknown-account" };
  }
  if (user.disabledAt !== undefined) {
    return { kind: "refused", reason: "disabled" };
  }
  // Older, not different: a token from a future epoch cannot exist, and one
  // from a lower epoch was signed before somebody revoked this account's
  // access. src/identity/tokens.ts sets out what that does and does not undo.
  if (verification.claims.token_epoch < user.tokenEpoch) {
    return { kind: "refused", reason: "stale-epoch" };
  }
  if (verification.claims.grant !== undefined && !grantIsLive(database, verification.claims.grant, user.id)) {
    return { kind: "refused", reason: "revoked-grant" };
  }

  return { kind: "identified", user, claims: verification.claims };
}

/** Identify the caller behind one `authorization` header. */
export function identifyCaller(
  database: DatabaseSync,
  keys: KeyStore,
  config: IdentityConfig,
  header: string | undefined,
  options: IdentifyOptions = {},
): CallerIdentification {
  return identifyToken(database, keys, config, bearerToken(header), options);
}
