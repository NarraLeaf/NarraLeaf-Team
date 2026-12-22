/**
 * The `up` command: from nothing to a running, healthy loreserver, with Team's
 * own endpoint beside it.
 *
 * Every step announces itself, because the first one can take a minute on a
 * slow connection and a silent program is indistinguishable from a stuck one.
 */
import { Housekeeping } from "./identity/housekeeping.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { Duplex } from "node:stream";

import type { WriteText } from "./cli.js";
import { guardedRequests, guardedUpgrades, type GrpcServer } from "./grpc/server.js";
import {
  audienceHosts,
  authUrl,
  callbackUrl,
  dataRemoteUrl,
  hostOf,
  identityConfig,
  jwksUrl,
  type IdentityConfig,
} from "./identity/config.js";
import { openMigratedDatabase } from "./identity/database.js";
import { IdentityEndpoint } from "./identity/endpoint.js";
import { discoveryDocument, type DiscoverySource } from "./identity/discovery.js";
import { KeyStore } from "./identity/keys.js";
import { identityLayout } from "./identity/layout.js";
import { storedRetentionDays, namedTokenLifetimes, persistIdentity } from "./identity/settings.js";
import { issueSetupCode } from "./identity/settings.js";
import { countUsers } from "./identity/users.js";
import { prepareLoreEnvironment } from "./lore/environment.js";
import {
  ensureLorelibNotices,
  LORELIB_VERSION,
  resolveLorelibArtifact,
} from "./lore/pin.js";
import { waitForHealth, healthCheckUrl } from "./loreserver/health.js";
import { verifyBinaryDigest, verifyBinaryVersion } from "./loreserver/identify.js";
import { ensureInstalled } from "./loreserver/install.js";
import { canReach, unreachableNotice } from "./loreserver/reach.js";
import { loreserverTrustFile } from "./loreserver/trust.js";
import {
  LORESERVER_SETTLE_MS,
  instanceLayout,
  writeInstance,
  type LoreserverAuth,
  type LoreserverPorts,
} from "./loreserver/layout.js";
import { LORESERVER_VERSION, resolveArtifact } from "./loreserver/pin.js";
import { Supervisor, describeExit } from "./loreserver/supervisor.js";
import { projectCleanupJob } from "./projects/delete.js";
import { ProjectReadings } from "./projects/refresh.js";
import { startAuthorizationService } from "./projects/service.js";
import { TeamBlobStore } from "./team/blobs.js";
import { createTeamSocket, type TeamSocket } from "./team/endpoint.js";
import { ProjectAuthorities } from "./authority/manager.js";
import { openProjectFiles } from "./authority/project.js";
import { OwedBytesStore } from "./authority/owedBytes.js";
import { loadProjectFiles } from "./authority/projectFiles.js";
import { commitSnapshot, seedWorkingCopy } from "./projects/workingCopy.js";
import { accountNotificationsTopic, projectDocTopic, projectTopic, TOPIC_ADMIN_REFUSALS, TOPIC_PROJECTS } from "./team/protocol.js";
import { digestJob } from "./collab/digest.js";
import { backupJob, removePidFile, writePidFile } from "./backup.js";
import { setNotificationAnnouncer } from "./collab/notifications.js";
import type { RecordedDecision } from "./identity/audit.js";
import { refuseUpgrade } from "./team/websocket.js";
import { ensureCertificates } from "./tls/authority.js";
import { readSuppliedCertificate, type SuppliedCertificate } from "./tls/supplied.js";
import { trustCommandFor } from "./tls/trust.js";
import { VERSION } from "./version.js";
import type { TeamService } from "./team/service.js";
import { sweepUploadLeftovers } from "./web/leftovers.js";
import { webHandler } from "./web/router.js";
import { consoleRoot } from "./web/console.js";
import { UpdateCheck } from "./updates.js";

export interface UpOptions extends LoreserverPorts {
  /** The storage root; everything Team writes goes underneath it. */
  readonly root: string;
  /**
   * True to configure loreserver to demand a Team server token. Without it the server
   * asks nobody who they are, which is what it did before Team could issue
   * tokens at all.
   */
  readonly identity?: boolean;
  /** False to never ask GitHub whether a newer Team has been released (src/updates.ts). On when absent. */
  readonly updateCheck?: boolean;
  /**
   * Identity settings an operator named; the rest keep their defaults.
   *
   * `hostnames` among them: the names people reach this Team server by go into the auth
   * endpoint's certificate and into every token's audience, and taking both
   * from one setting is what stops a Team server whose certificate names a host issuing
   * tokens that do not.
   */
  readonly overrides?: Partial<IdentityConfig>;
  /**
   * A certificate an operator already holds, presented to clients that ask for
   * a name it covers.
   *
   * Team's own is still issued and still served: loreserver reaches this same
   * listener at the loopback and verifies it against Team's authority, and no
   * public certificate names 127.0.0.1. src/tls/supplied.ts sets that out.
   */
  readonly certificate?: { readonly certPath: string; readonly keyPath: string };
  /**
   * Aborted to bring the command down. Without one, `up` runs until
   * loreserver can no longer be kept alive.
   */
  readonly signal?: AbortSignal;
}

/** A promise that settles when the signal is aborted, and never otherwise. */
function whenAborted(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    return new Promise<void>(() => {});
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The environment that lets loreserver reach Team's https auth endpoint.
 *
 * `auth_url` serves two callers at once. It is where a client is told to sign
 * in, so it has to be the https origin — and it is also where loreserver itself
 * asks whether a caller may touch a repository. Measured against loreserver
 * 0.8.6 on Windows, with the endpoint on https and nothing else done:
 *
 *   - loreserver does connect, and does start a TLS handshake.
 *   - It refuses the certificate with `tlsv1 alert unknown ca` (alert 48), and
 *     the call fails with "Failed to connect to rebac service". A repository
 *     cannot be created, and no repository can be opened.
 *   - Its TLS client is rustls with `rustls-native-certs`, which reads
 *     `SSL_CERT_FILE` before it reads the platform's own store.
 *   - With `SSL_CERT_FILE` naming Team's authority, the handshake completes and
 *     the whole flow works: `nlteam project create` succeeds and Team logs the
 *     `CreateResource` call arriving on the TLS listener.
 *
 * So the authority is handed to loreserver directly rather than by asking an
 * operator to install it on the server machine as well. It is narrower than a
 * trust store change in both directions: only this process is affected, and
 * only for as long as Team is running it.
 *
 * The one thing it costs is that loreserver, while Team supervises it, trusts
 * Team's authority and no other — plus, where an operator supplied a
 * certificate, the chain in that file, since loreserver now reaches this
 * endpoint by its public name and may be shown that certificate. Everything a
 * Team-configured loreserver reaches is Team — the JWKS over the loopback in
 * plain HTTP, and this endpoint — so there is nothing else for it to verify. A configuration that
 * gave it a remote store or a telemetry endpoint over https would need the
 * public roots back, and this is the line that would have to change.
 */
function loreserverTrustAnchor(trustFile: string): Record<string, string> {
  return { SSL_CERT_FILE: trustFile };
}

/** What loreserver has to be told when identity is switched on. */
function loreserverAuth(config: IdentityConfig): LoreserverAuth {
  return {
    issuer: config.issuer,
    // One entry: this is the audience loreserver requires, not the whole of
    // what a token carries. A token is accepted when its `aud` array holds it.
    audience: [config.audience],
    jwksUrl: jwksUrl(config.teamPort),
    // The address clients are given, because loreserver hands this same value
    // to every client as where its sign-in lives. src/identity/config.ts says
    // why it cannot be the loopback, and src/loreserver/reach.ts covers the
    // router that will not loop it back.
    callbackUrl: callbackUrl(config),
  };
}

/**
 * Install, configure, start and supervise loreserver, then wait.
 *
 * Returns the process exit code.
 */
export async function up(
  options: UpOptions,
  stdout: WriteText,
  stderr: WriteText,
): Promise<number> {
  const ports: LoreserverPorts = {
    dataPort: options.dataPort,
    healthPort: options.healthPort,
  };
  const config = identityConfig(options.overrides ?? {});
  const identity = identityLayout(options.root);

  let supervisor: Supervisor | undefined;
  // Made before anything can fail so the way out can always stop it; started
  // once the server is up, so a slow GitHub never delays a start.
  const updates = new UpdateCheck({ enabled: options.updateCheck !== false });
  let endpoint: IdentityEndpoint | undefined;
  let authorizationTls: GrpcServer | undefined;
  let devConsole: Server | undefined;
  let database: DatabaseSync | undefined;
  let readings: ProjectReadings | undefined;
  let projectAuthorities: ProjectAuthorities | undefined;
  /**
   * The sessions, once there are any.
   *
   * Declared out here because two things reach it and they are made at
   * different moments: the reader announces what it has read, and stopping this
   * process ends every session. Both are written before or after the socket
   * exists, so each goes through this and checks.
   */
  let team: TeamSocket | undefined;
  /** Where a live session's files wait for the machines that are short of them. */
  let blobs: TeamBlobStore | undefined;
  let housekeeping: Housekeeping | undefined;
  let pidWritten = false;

  try {
    const artifact = resolveArtifact();
    const layout = instanceLayout(options.root, artifact.binaryName);
    stdout(`loreserver ${LORESERVER_VERSION} for ${artifact.target}\n`);
    if (artifact.caveat !== undefined) {
      stdout(`note: ${artifact.caveat}\n`);
    }
    stdout(`storage root ${layout.root}\n`);

    // Identity comes up first: it is quick, and a port already taken is worth
    // discovering before a download rather than after one.
    database = await openMigratedDatabase(identity.databasePath);
    // So `nlteam restore` can tell a server is running here and refuse.
    await writePidFile(identity.root);
    pidWritten = true;
    // What this server is being brought up as, written down before anything can
    // mint against it. A token's audience depends on the ports and the host
    // names, and a `nlteam token mint` run in another terminal has no command
    // line telling it either — so it reads this. Refreshed on every start, so
    // that `up --hostname newname` is what moves the deployment's identity.
    persistIdentity(database, config);
    const keys = await KeyStore.open(identity.keysDir);
    // The keys directory is read again on every request, so that a
    // `nlteam key rotate` in another terminal is published without this process
    // being restarted. It is a handful of small files, and the document is
    // fetched rarely.
    const identityRoutes = {
      jwks: async () => {
        await keys.reload();
        return keys.jwks();
      },
      version: VERSION,
    };
    // Brought up first: it is quick, and a port already taken is worth
    // discovering before a download rather than after one. What it serves is
    // served on the TLS listener as well, and src/identity/endpoint.ts records
    // why loreserver cannot be sent there for it.
    endpoint = await IdentityEndpoint.start({ ...identityRoutes, port: config.teamPort });
    stdout(`identity endpoint on ${endpoint.url}, signing with ${keys.signingKey.kid}\n`);

    // What answers every question about a caller, on the one listener this
    // process opens for it. There was a second: a plaintext copy of this
    // service on the loopback, for a caller that could not verify a
    // certificate. There is no such caller — loreserver is told the https
    // address and runs with this server's own authority as its trust anchor —
    // so what that listener amounted to was this service, unencrypted and
    // answering, on a port nothing was ever pointed at.
    const service = {
      database,
      keys,
      config,
      // Only what --token-lifetime named on this command line. Everything else
      // about the two lifetimes is read from the database as each token is
      // minted, so changing a stored one reaches this process without a
      // restart.
      namedLifetimes: namedTokenLifetimes(options.overrides ?? {}),
      log: (line: string) => stdout(`${line}\n`),
      // The one way the path that answers every repository access reaches the
      // sessions this process is holding. `team` is made further down and is
      // read through the optional call, exactly as the reader's `onChange`
      // below is: a refusal decided before the socket exists, or in a build
      // that has no socket, goes to the log and to the decisions table and is
      // told to nobody, which is what happened to every one of them until now.
      refused: (decision: RecordedDecision) => {
        team?.hub.publish(TOPIC_ADMIN_REFUSALS, { kind: "decision-refused", decision });
      },
      // The other half of a project going, for the path a person did not take:
      // loreserver saying a repository is gone leaves every open Studio holding
      // a list that names it and this server holding what it read of the
      // repository. Both are dealt with here rather than inside the service,
      // which knows about neither, and both through the optional call for the
      // reason `refused` above is - the socket and the reader are made further
      // down. It is what `projects.forget` does on the other path, in the same
      // order, so that a project going one way is a project going the other.
      forgotten: (projectId: string, audience: ReadonlySet<string>) => {
        readings?.forget(projectId);
        const gone = { kind: "project-forgotten", project: projectId } as const;
        team?.hub.publish(TOPIC_PROJECTS, gone, audience);
        team?.hub.publish(projectTopic(projectId), gone, audience);
      },
      onError: (error: Error) => stderr(`nlteam: authorization service: ${error.message}\n`),
    };
    // The certificates are generated before the listener that needs them, and
    // on every start rather than only the first: the endpoint's own certificate
    // is reissued as it approaches its expiry or when a host name is added, and
    // neither of those should wait for somebody to notice.
    const certificates = await ensureCertificates(options.root, {
      hostnames: config.hostnames,
    });
    if (certificates.generatedAuthority) {
      stdout(`generated a certificate authority in ${certificates.authority.layout.tlsDir}\n`);
    }
    if (certificates.issuedLeafBecause !== undefined) {
      stdout(
        `issued a certificate for the auth endpoint: ${certificates.issuedLeafBecause}\n`,
      );
    }

    // Read before anything binds a port. A pair that does not go together is a
    // handshake that fails on somebody else's machine, reported to them as a
    // certificate problem that says nothing about a key, so it is worth finding
    // out here and refusing to start.
    const supplied: SuppliedCertificate | undefined =
      options.certificate === undefined
        ? undefined
        : await readSuppliedCertificate(options.certificate.certPath, options.certificate.keyPath);

    // Everything the version control library reads out of the environment is
    // settled here, before a single thing in this process can ask it for
    // anything — src/lore/environment.ts says what the two variables are and
    // what each one costs to get wrong. Deliberately not left to the reader's
    // first pass: a decision made inside a loop is a decision that has to win a
    // race, and the one it kept losing looked exactly like a permission error.
    //
    // Both Lore clients on this machine — loreserver, and this process reading
    // its own repositories — reach the sign-in endpoint by its public name (see
    // callbackUrl), which is answered with the supplied certificate where one
    // covers it. So both trust one file: Team's authority, plus that chain.
    const trustFile = await loreserverTrustFile(
      certificates.authority.layout.tlsDir,
      certificates.authority.layout.caCertPath,
      certificates.authority.pem,
      supplied?.certPem,
    );
    const lore = prepareLoreEnvironment(options.root, process.env, trustFile);
    if (lore.credentials !== undefined) {
      stdout(`this server signs in to its own repositories through ${lore.credentials}\n`);
    }
    if (lore.withoutAuthority !== undefined) {
      stderr(`nlteam: ${lore.withoutAuthority}\n`);
    }

    // The repositories are read beside whatever is answering questions about
    // them rather than in front of it. A Studio installation asks what a
    // project's history says over the API below, and an answer that waited for
    // a clone would be an answer that arrived after the person had gone.
    //
    // Made here because what it holds is handed to the API below, and started
    // further down, once loreserver is answering. Reading before then is a pass
    // that fails for the one reason nobody needs telling about — the server it
    // reads through has not started yet — and the sentence it produced said so
    // about every project on every start.
    const projects = new ProjectReadings({
      root: identity.root,
      database,
      config,
      // The one place a repository Team cannot read is said out loud. It is not
      // an error and nothing waits on it: `up` goes on to start loreserver
      // whatever this says, and every answer goes on reporting the project as
      // unread. What it stops is a reader that has never once worked being
      // indistinguishable from one that has not finished its first clone.
      onReadability: (line) => stdout(`${line}\n`),
      // Published on that project's own topic and not on the list's. One pass
      // over the repositories touches every project, so announcing each of them
      // to whoever holds the list would have every open Studio re-read the
      // whole thing once a minute for nothing. The list moves when somebody
      // makes a project or takes one off, which the method that did it says on
      // the list's topic itself.
      onChange: (projectId) => {
        team?.hub.publish(projectTopic(projectId), { kind: "project-read", project: projectId });
      },
    });
    readings = projects;

    // Retention, webhook retries and the other jobs that run on the hour.
    housekeeping = new Housekeeping(database);
    // Daily and weekly digests: whoever is due when the hour comes round.
    housekeeping.add(digestJob);
    housekeeping.add(projectCleanupJob(identity.root, (line) => stderr(`${line}\n`)));
    // Scheduled backups, when `backup.every_hours` asks for them.
    housekeeping.add(backupJob(identity.root, (line) => stdout(`${line}\n`)));
    housekeeping.start();
    // Notifications written away from a request (a watched project's commit found by a refresh)
    // reach the account's open sessions through the hub, once there is one.
    setNotificationAnnouncer((accountId, notification) => {
      team?.hub.publish(accountNotificationsTopic(accountId), { kind: "notification", notification }, new Set([accountId]));
    });

    // Opened before the service below, because whether there is one is part of
    // what this server announces. Opening empties the directory: a file in it
    // belongs to a live session, live sessions are held in memory, and this
    // process starting means every one of them has ended.
    const blobStore = await TeamBlobStore.open(options.root);
    blobs = blobStore;
    // The same reasoning, for the uploads that go through a file of their own
    // before they have a name: nothing is arriving yet, so whatever a stopped
    // server left half written is nobody's.
    await sweepUploadLeftovers(options.root, (line) => stdout(`${line}\n`));
    stdout(`live session files wait under ${identity.root}
`);

    // The project authorities: where team projects' documents live while
    // people edit them, and what commits their history versions. Opened and
    // snapshotted through the same working copies and tokens the reader uses.
    const authorities = new ProjectAuthorities({
      database,
      // Read each pass, so an operator's change reaches the next one rather than the next start.
      retainMs: () => (database === undefined ? undefined : storedRetentionDays(database) * 24 * 60 * 60_000),
      open: async (projectId) => {
        const options = await projects.workingCopyOptions(projectId);
        return options === undefined ? undefined : openProjectFiles(options, (line) => stdout(`${line}\n`));
      },
      openAt: (projectId, revision) =>
        projects.revisionFiles(projectId, revision, async (tree) => ({
          ...(await loadProjectFiles(
            tree.files,
            async (path) => tree.read(path),
            { log: (line) => stdout(`${line}\n`) },
          )),
          revision: tree.revision,
        }), { clone: true }),
      commit: async (projectId, files, message, blobs, keep) => {
        const options = await projects.workingCopyOptions(projectId);
        if (options === undefined) {
          throw new Error("no such project");
        }
        const saved = await commitSnapshot({ ...options, removeMissing: true }, files, message, blobs, keep);
        if (saved.revision !== undefined) {
          projects.request(projectId);
        }
        return saved;
      },
      // A project made from an uploaded package: its files go straight into the working copy as
      // the first version, and the reader is asked to look again so every list stops calling it empty.
      seed: async (projectId, write, message) => {
        const options = await projects.workingCopyOptions(projectId);
        if (options === undefined) {
          throw new Error("no such project");
        }
        const result = await seedWorkingCopy(options, write, message);
        projects.request(projectId);
        return result;
      },
      // Arrived bytes wait here for the next version, because the blob store is emptied on start.
      keepBytes: new OwedBytesStore(options.root),
      // An asset's file, once its author's Studio has finished putting it down here.
      collectBytes: async (projectId, transferId) => {
        const described = blobStore.describe(projectId, transferId);
        if (described === undefined || !described.complete) {
          return undefined;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of blobStore.read(projectId, transferId, 0)) {
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      },
      publish: (projectId, event) => {
        team?.hub.publish(projectDocTopic(projectId), event);
      },
      log: (line) => {
        stdout(`${line}\n`);
      },
    });
    authorities.start();
    blobStore.onComplete((project, transfer) => {
      void authorities.bytesArrived(project, transfer);
    });
    projectAuthorities = authorities;

    const studio: TeamService = {
      database,
      keys,
      config,
      // The root as the layout resolved it rather than as it was typed, so that
      // what this server says about where it keeps things is the path it is
      // actually reading and writing.
      root: identity.root,
      // What --token-lifetime named on this command line, so that the sign-in
      // route hands out the same lifetime the exchange does. Everything else
      // about the two lifetimes is read from the database as each token is
      // minted, so changing a stored one reaches this process without a restart.
      namedLifetimes: namedTokenLifetimes(options.overrides ?? {}),
      dataPort: ports.dataPort,
      healthPort: ports.healthPort,
      blobs: true,
      // For the token the sign-in route hands out, which travels to a machine
      // that may not yet trust this server — the same claim `nlteam token mint`
      // writes, for the same reason.
      fingerprint: certificates.authority.fingerprint256,
      updates,
      readings: projects,
      authorities,
      log: (line) => {
        stdout(`${line}\n`);
      },
    };

    // Made here rather than beside the listener because it needs the service
    // above and the listener needs it: one object, handed to the thing that
    // starts sessions and to the things that publish into them.
    const socket = createTeamSocket({
      service: studio,
      version: VERSION,
      host: hostOf(config.authOrigin),
    });
    team = socket;

    // The one address an author is given resolves to the listener below. It
    // answers before they have an account, which is the point: a server that
    // cannot say where to sign in is a server somebody has to be told about in
    // a chat message.
    const discovery: DiscoverySource = {
      database,
      // What this server is called until somebody names it, which is read out
      // of the database as each request is answered rather than here.
      host: hostOf(config.authOrigin),
      auth: { required: options.identity === true, url: authUrl(config) },
      data: { url: dataRemoteUrl(hostOf(config.authOrigin), config.dataPort) },
      // The one capability list, taken from the socket that works it out - the
      // same answer its `hello` frame carries, from the same function rather
      // than from a copy of its result. Worked out from what this build actually
      // answers rather than written down a second time: a capability announced
      // by a build that does not serve it is the one failure a client cannot
      // recover from, because checking before asking is the whole of what a
      // capability is for.
      capabilities: team.capabilities,
      authority: { sha256: certificates.authority.fingerprint256 },
      version: VERSION,
    };

    const pages = webHandler(() => discoveryDocument(discovery), {
      identity: identityRoutes,
      studio,
      blobs: { store: blobStore, presence: socket.presence, service: studio },
      console: { service: studio, root: consoleRoot(), publish: (topic, payload, audience) => socket.hub.publish(topic, payload, audience) },
    });
    const upgradeTeam = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (team?.handleUpgrade(request, socket, head) === true) {
        return;
      }
      // Still speaking HTTP at this point, so this is a status and a sentence
      // rather than a dropped socket. See src/team/endpoint.ts.
      refuseUpgrade(socket, 404, "nothing at that address accepts a WebSocket");
    };
    authorizationTls = await startAuthorizationService({
      ...service,
      port: config.authTlsPort,
      // Every interface, not the loopback: this is the listener a Studio
      // installation on somebody else's machine reaches, and it is the only one
      // this process opens.
      anyInterface: true,
      portOption: "--auth-tls-port",
      tls: {
        cert: certificates.leafCertPem,
        key: certificates.leafKeyPem,
        ...(supplied === undefined
          ? {}
          : { forNames: { cert: supplied.certPem, key: supplied.keyPem } }),
      },
      http1: pages,
      upgrade: upgradeTeam,
    });
    devConsole = await startDevConsole(process.env, pages, upgradeTeam, stdout);
    stdout(
      `auth endpoint on port ${config.authTlsPort} of every interface, over TLS, ` +
        `reached as ${authUrl(config)}\n`,
    );
    stdout(`its certificate authority is ${certificates.authority.fingerprint256}\n`);
    if (supplied !== undefined) {
      // Said before the paragraph about comparing a fingerprint, because for a
      // client reaching one of these names there is nothing to compare.
      stdout(
        `${supplied.certPath} is presented to anyone asking for ` +
          `${supplied.names.join(", ") || "a name it does not carry"}, ` +
          `and those machines need trust nothing\n`,
      );
      if (supplied.expired) {
        stderr(
          `nlteam: ${supplied.certPath} expired on ${supplied.certificate.validTo}. ` +
            `Clients will refuse it; this server is still serving it.\n`,
        );
      }
    }
    stdout(
      "a machine that has not trusted this server cannot connect: compare\n" +
        "that fingerprint with\n" +
        `      nlteam trust --root ${identity.root}\n` +
        `      and then run ${trustCommandFor(certificates.authority.layout.caCertPath)}\n`,
    );

    // Where the binary is decides nothing else: it is the one thing not under
    // the storage root, and src/loreserver/install.ts answers with the path
    // that was actually used rather than the one a layout would predict.
    const install = await ensureInstalled(layout, artifact, {
      onAlreadyInstalled: (path) => stdout(`already installed at ${path}\n`),
      onFetching: (url) => stdout(`fetching ${url}\n`),
      onVerifying: (bytes) =>
        stdout(`verifying ${bytes.toLocaleString("en-US")} bytes against the pinned checksum\n`),
      onExtracting: (binDir) => stdout(`extracting into ${binDir}\n`),
    });

    // The version control library arrives through npm, which does not carry
    // the two files it is redistributed under; they come from the release
    // instead. Nothing depends on this having worked — it is an obligation of
    // shipping somebody else's library, not a precondition of running — so a
    // machine that cannot reach GitHub says so once and carries on.
    const lorelib = resolveLorelibArtifact();
    if (lorelib !== undefined) {
      try {
        const notices = await ensureLorelibNotices(options.root, lorelib);
        if (!notices.alreadyPresent) {
          stdout(`kept lorelib ${LORELIB_VERSION}'s license and notices in ${notices.directory}\n`);
        }
      } catch (error) {
        stderr(`nlteam: could not fetch lorelib's license and notices: ${describeError(error)}\n`);
      }
    }

    // Both checks run on every start, including one that installed nothing:
    // the archive digest says what was downloaded, which is not the same as
    // what is on disk now.
    await verifyBinaryDigest(install.binaryPath, artifact.binarySha256);
    const reported = await verifyBinaryVersion(install.binaryPath, LORESERVER_VERSION);
    stdout(
      `verified ${install.binaryPath} is loreserver ${reported}, matching its pinned checksum\n`,
    );

    const auth = options.identity === true ? loreserverAuth(config) : undefined;
    await writeInstance(layout, ports, auth);
    stdout(`wrote ${layout.configPath}\n`);
    if (auth === undefined) {
      // On stderr, and saying what it costs rather than what to type. This is
      // the branch somebody has to ask for: loreserver is configured with no
      // authorization at all, so nothing between a stranger and every
      // repository on this server is left, and the accounts, the tokens and
      // the keys this process is otherwise about are not consulted once.
      stderr(
        "nlteam: --no-identity: loreserver will accept any client that can reach it, and\n" +
          "        Team will not be asked about anybody. Every repository on this server is\n" +
          "        readable and writable by whoever finds the port.\n",
      );
    } else {
      stdout(`loreserver will demand a token from ${auth.issuer} for ${auth.audience[0]}\n`);
      stdout(`clients are told to sign in at ${authUrl(config)}\n`);
      // The remotes a token authorises, spelled out. A client will not send its
      // token to a remote its audience does not name, so an operator whose
      // collaborators connect by a name that is missing here has a Team server that
      // works from its own machine and nowhere else.
      stdout(
        `tokens are good for ${audienceHosts(config)
          .map((host) => dataRemoteUrl(host, config.dataPort))
          .join(", ")}\n`,
      );
      stdout(
        `loreserver asks about callers at ${auth.callbackUrl}, the same address, and is given ${
          certificates.authority.layout.caCertPath
        }\n      as the only authority it trusts while Team runs it\n`,
      );
      // Asked before loreserver starts, so a router that will not loop the
      // public address back is a sentence now rather than a rebac failure on
      // the first project create. A warning, not a refusal: the name may come
      // to resolve (a DNS change, a hosts entry) without this process restarting.
      if (!(await canReach(auth.callbackUrl))) {
        stderr(unreachableNotice(auth.callbackUrl));
      }
    }

    // Only a failure that ends supervision should cut the health wait short; a
    // single early exit is followed by a restart and may still come good.
    let supervisionError: Error | undefined;

    supervisor = new Supervisor({
      name: "loreserver",
      command: install.binaryPath,
      args: ["--config", layout.configDir],
      logPath: layout.logPath,
      settleMs: LORESERVER_SETTLE_MS,
      // See the note on loreserverTrustAnchor: without this, loreserver cannot
      // reach the https `auth_url` it was configured with, and every repository
      // access fails.
      ...(auth === undefined ? {} : { env: loreserverTrustAnchor(trustFile) }),
      onEvent: (event) => {
        switch (event.kind) {
          case "started":
            stdout(`started loreserver, pid ${event.pid}\n`);
            break;
          case "exited":
            if (!event.deliberate) {
              stderr(`nlteam: loreserver exited: ${describeExit(event.code, event.signal)}\n`);
            }
            break;
          case "restarting":
            stderr(
              `nlteam: restarting loreserver in ${(event.delayMs / 1000).toFixed(2)}s ` +
                `after ${event.consecutiveFailures} failure(s)\n`,
            );
            break;
          case "gave-up":
            supervisionError = event.error;
            break;
        }
      },
    });

    stdout(`logging to ${layout.logPath}\n`);
    await supervisor.start();

    const elapsedMs = await waitForHealth(ports.healthPort, {
      abandonReason: () => supervisionError?.message,
    });
    stdout(
      `healthy after ${(elapsedMs / 1000).toFixed(1)}s: ${healthCheckUrl(ports.healthPort)}\n`,
    );
    stdout(`gRPC and QUIC on port ${ports.dataPort}\n`);

    // Now, and not before: every read goes through the server that has just
    // this moment become able to answer. Nothing waits on this — the API and
    // the interface have been served for several steps already, and a project
    // nobody has read yet is drawn as one nobody has read yet.
    projects.start();

    // Last, so that it is the thing left on the screen rather than something
    // scrolled away by a download.
    printFirstAccountNotice(database, identity.root, authUrl(config), stdout);

    updates.start();
    if (options.updateCheck === false) stdout("not checking for newer releases (--no-update-check)\n");

    stdout("press Ctrl-C to stop\n");

    // Whichever comes first: the operator interrupting, or supervision ending.
    const failure = await Promise.race([
      supervisor.failed,
      whenAborted(options.signal).then(() => undefined),
    ]);

    // While loreserver is still there to take it: whatever was edited since
    // the last version is saved as one more. The log holds it either way.
    await projectAuthorities?.stop().catch(() => undefined);
    await supervisor.stop();

    if (failure !== undefined) {
      stderr(`nlteam: ${failure.message}\n`);
      return 1;
    }
    stdout("stopped loreserver\n");
    return 0;
  } catch (error) {
    // Anything raised after the child was spawned still has to take it down;
    // leaving a loreserver behind after a failed `up` would be worse than the
    // failure itself.
    if (supervisor !== undefined) {
      await supervisor.stop();
    }
    stderr(`nlteam: ${describeError(error)}\n`);
    return 1;
  } finally {
    // First, with a sentence: every Team socket is told the server is going and closed, so a
    // client reconnects later rather than into a machine on its way down - and so no open socket
    // is left for the listeners below to wait on.
    team?.hub.closeAll("this server is shutting down");
    // Both servers hold a listening socket and the database a file handle; any
    // of them would keep the process alive after the work is over.
    if (endpoint !== undefined) {
      await endpoint.close();
    }
    if (devConsole !== undefined) {
      devConsole.closeAllConnections();
      await new Promise<void>((resolve) => devConsole?.close(() => resolve()));
    }
    if (authorizationTls !== undefined) {
      await authorizationTls.close();
    }
    // On the way out of a failure as well: stops the snapshot timer, and
    // tries once more for anything unsaved (the log has it regardless).
    await projectAuthorities?.stop().catch(() => undefined);
    // It holds a sweep timer and parked readers, each of which is a response
    // waiting for a byte that is not going to come now.
    blobs?.close();
    updates.stop();
    housekeeping?.stop();
    setNotificationAnnouncer(undefined);
    // It holds a timer and a reader that would go on reading repositories
    // through a database that is about to be closed under it.
    readings?.stop();
    database?.close();
    if (pidWritten) await removePidFile(identity.root);
  }
}

/**
 * Say how to make the first account, while there is no account yet.
 *
 * `up` does not make one itself. It runs until it is interrupted, and the
 * command that makes an account reads a password from standard input, so the
 * two cannot be the same command: whoever is running this needs a second
 * terminal, and what they need from this one is the line to type into it.
 *
 * Once an account exists, nothing is printed again.
 */
function printFirstAccountNotice(
  database: DatabaseSync,
  root: string,
  url: string,
  stdout: WriteText,
): void {
  if (countUsers(database) > 0) {
    return;
  }
  // A fresh code on every start: one printed by an earlier run, scrolled away
  // in some other terminal, should not stay good for ever.
  const code = issueSetupCode(database);
  stdout("\n");
  stdout("This server has no accounts. Set it up in a browser:\n");
  stdout("\n");
  stdout(`    ${url}/console/setup    setup code: ${code}\n`);
  stdout("\n");
  stdout("or make the first account from another terminal:\n");
  stdout("\n");
  stdout(`    nlteam init <username> --root ${root}\n`);
  stdout("\n");
  stdout("Either way it joins the admin group.\n");
}

/**
 * A plain-HTTP copy of the console on the loopback, for working on the page.
 *
 * Only when `NLTEAM_DEV_CONSOLE_PORT` names a port, and only on 127.0.0.1: a
 * browser on this machine can then open the console without trusting this
 * server's own certificate authority first. It serves exactly what the TLS
 * listener serves - the same handler, the same socket - so nothing behaves
 * differently there; browsers treat the loopback as a secure origin, so the
 * session cookie still works.
 */
async function startDevConsole(
  env: NodeJS.ProcessEnv,
  pages: (request: IncomingMessage, response: ServerResponse) => void,
  upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
  stdout: WriteText,
): Promise<Server | undefined> {
  const named = env["NLTEAM_DEV_CONSOLE_PORT"];
  if (named === undefined || named === "") return undefined;
  const port = Number(named);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    stdout(`NLTEAM_DEV_CONSOLE_PORT is not a port (${named}); no development console\n`);
    return undefined;
  }
  // Guarded exactly as the TLS listener guards them: a fault in one request or
  // one socket must not be able to end the process from here either.
  const report = (error: Error): void => stdout(`nlteam: development console: ${error.message}\n`);
  const server = createServer(guardedRequests(pages, report));
  server.on("upgrade", guardedUpgrades(upgrade, report));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  stdout(`development console on http://127.0.0.1:${port}/console/ (loopback only, plain HTTP)\n`);
  return server;
}
