/**
 * The environment variables the version control library reads, decided
 * once, before anything asks it for anything.
 *
 * All are process-wide and all are read by native code Team does not
 * control, so none can be decided lazily by whichever code path happens to
 * reach Lore first. They are settled here, from one function, called once by
 * whichever command reads a repository, and nothing below this layer touches
 * `process.env` again.
 *
 * ## The credential store, and why Team needs one of its own
 *
 * Lore keeps the sessions a client has signed in with in **one store per
 * machine and per user** — on Windows `%LOCALAPPDATA%\Epic Games\lore\`, and
 * the equivalent elsewhere. Every Lore client that account runs shares it: a
 * Studio installation, the `lore` command, and Team.
 *
 * That store would be merely untidy if a session were looked up by the server
 * it belongs to. It is not. Measured against lorelib 0.8.6, for a call that
 * names no account the client selects a session **by the host of the remote it
 * is dialling** and says so:
 *
 *     [lore_transport::auth::exchange] Selected identity 6ef48853-…,
 *                                      authenticated for 127.0.0.1
 *
 * — where `6ef48853-…` was an account of an entirely different Team server that
 * had run on that machine earlier, and the caller had just signed in as
 * somebody else. It is not the port and not the auth endpoint: those were both
 * set to this server, and the stale session was chosen anyway.
 *
 * What follows is not a permission failure and does not read like one.
 * `loreserver` cannot find a signing key for a token this Team server never
 * issued, refuses the lookup with `Not allowed (KeyNotFound(NotFound))`, and
 * the client reports **"Not authorized to access repository"** — before Team is
 * asked whether the caller may have it, which is why a server whose every read
 * fails this way has nothing at all in its authorization log.
 *
 * On a machine that has run one Team server this never happens. On the machine
 * of anybody who has run two — a second port, a fresh storage root, a test
 * server beside the real one — every read fails, for ever, and the sentence
 * blames the operator's permissions.
 *
 * So Team is given a store of its own under the storage root, with no session
 * in it from any other server. It also stops Team writing into the store an
 * operator's own Studio is using, which it had no business being in.
 *
 * That leaves the sessions Team opened itself, and there is more than one: a
 * project is reached as an account that may open it, and two projects need not
 * have one in common. Which of them a call uses is said by the call, in
 * `identity` (`CheckoutOptions` in src/projects/cache.ts). One that names nobody
 * may be made as the owner of another project, and refused.
 *
 * The key those sessions are sealed with moves into the same directory. Left
 * in the platform's secret store, it is the one piece still shared with every
 * Lore client on the machine, and on macOS each sign-in rewrites the keychain
 * item: Team's process is stopped by a system dialog that no one running a
 * server is watching, and every Studio call waiting on it times out and reads
 * as the server being offline.
 *
 * ## The trust anchor
 *
 * A `loreserver` told to demand a token sends its clients to Team's https
 * endpoint to exchange one, and Team is one of those clients. Lore's TLS is
 * rustls, which verifies that endpoint against `rustls-native-certs` — and a
 * Team server's authority is one it generated for itself, which no store on
 * earth holds. Without this the exchange fails with "failed to connect to auth
 * endpoint: transport error" and every clone that follows is refused.
 *
 * `SSL_CERT_FILE` is the channel because it is the one `rustls-native-certs`
 * offers, and it is what `up` already hands `loreserver` for the same reason.
 * It replaces the trust store rather than adding to it, which is right here:
 * everything this library talks to is this Team server. Node's own outbound TLS
 * — the release downloads — does not read it.
 *
 * An operator who set either variable themselves is left alone, in both cases.
 * Somebody who has pointed Lore at a shared credential store or a trust bundle
 * of their own has a reason, and Team quietly replacing it would be the same
 * class of surprise this file exists to remove.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { tlsLayout } from "../tls/authority.js";

/** What rustls-native-certs reads instead of the platform's own trust store. */
export const TRUST_ANCHOR_VARIABLE = "SSL_CERT_FILE";

/**
 * The directory Lore keeps its sessions in.
 *
 * Measured: given this, lorelib writes `tokens.toml` and `tokens.toml.lock`
 * into it and reads nothing from the machine-wide store.
 */
export const CREDENTIALS_VARIABLE = "LORE_AUTH_PATH";

/**
 * Where Lore keeps the key it encrypts those sessions with.
 *
 * This is not a directory. Its one useful value is {@link FILE_KEY_STORE}; left
 * unset, lorelib keeps the key in the platform's secret store — on macOS the
 * login keychain item `com.epicgames.urc`, shared with every other Lore client
 * on the machine — and writes it back on every sign-in. A process the keychain
 * does not recognise is stopped by a system dialog on each of those writes, and
 * a server stopped by a dialog answers no calls until somebody clicks it.
 * Measured on lorelib 0.8.6: with {@link FILE_KEY_STORE} the key is written to
 * `sec-lore_encryption_key` beside the sessions and the keychain is never read.
 */
export const KEY_STORE_VARIABLE = "LORE_AUTH_STORE";

/** The value of {@link KEY_STORE_VARIABLE} that keeps the key in a file. */
export const FILE_KEY_STORE = "fallback";

/** Where one storage root keeps the sessions Team has signed in with. */
export function credentialsDir(root: string): string {
  return join(resolve(root), "credentials");
}

/** What was decided, for a caller that says what it did. */
export interface LoreEnvironment {
  /** The trust anchor Team set, or undefined where it left one alone. */
  readonly trustAnchor: string | undefined;
  /** The credential store Team set, or undefined where it left one alone. */
  readonly credentials: string | undefined;
  /**
   * Why the trust anchor could not be set, or undefined if it was.
   *
   * One case: a storage root `up` has never run against has no authority to
   * point at. It is worth a sentence rather than an exception — the interface
   * opens on such a root on purpose — and the next `up` settles it.
   */
  readonly withoutAuthority: string | undefined;
}

/**
 * Settle these variables for this process.
 *
 * Idempotent, and safe to call from more than one command: a value already in
 * the environment — Team's own from an earlier call, or an operator's — is
 * kept.
 */
export function prepareLoreEnvironment(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
  anchor?: string,
): LoreEnvironment {
  return {
    ...trust(root, env, anchor),
    credentials: store(root, env),
  };
}

function named(env: NodeJS.ProcessEnv, variable: string): boolean {
  const value = env[variable];
  return value !== undefined && value !== "";
}

/**
 * `anchor` is the file to name in place of the bare authority, where `up` has
 * written one that also holds a supplied certificate's chain
 * (src/loreserver/trust.ts). Every other command reads with the authority alone.
 */
function trust(
  root: string,
  env: NodeJS.ProcessEnv,
  anchor?: string,
): Pick<LoreEnvironment, "trustAnchor" | "withoutAuthority"> {
  if (named(env, TRUST_ANCHOR_VARIABLE)) {
    return { trustAnchor: undefined, withoutAuthority: undefined };
  }
  const { caCertPath, tlsDir } = tlsLayout(root);
  // Checked rather than assumed: rustls reads the file on every connection, so
  // naming one that is not there is not an error now — it is a handshake that
  // fails much later with a sentence about permissions. The whole point of
  // this file is that such a failure is never silent again.
  if (!existsSync(caCertPath)) {
    return {
      trustAnchor: undefined,
      withoutAuthority:
        `this server has no certificate authority in ${tlsDir} yet, so its own ` +
        "repositories cannot be read until up has run once against this root",
    };
  }
  const file = anchor !== undefined && existsSync(anchor) ? anchor : caCertPath;
  env[TRUST_ANCHOR_VARIABLE] = file;
  return { trustAnchor: file, withoutAuthority: undefined };
}

function store(root: string, env: NodeJS.ProcessEnv): string | undefined {
  if (named(env, CREDENTIALS_VARIABLE)) {
    return undefined;
  }
  const directory = credentialsDir(root);
  // 0700, for the reason the keys directory is: what lands in here is a live
  // session on every repository this server holds, and with the key below, the
  // key that opens them.
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  env[CREDENTIALS_VARIABLE] = directory;
  // Only alongside a store Team chose. An operator who named a store of their
  // own may hold sessions sealed with a key in the platform's secret store, and
  // moving the key out from under them would make every one unreadable.
  if (!named(env, KEY_STORE_VARIABLE)) {
    env[KEY_STORE_VARIABLE] = FILE_KEY_STORE;
  }
  return directory;
}
