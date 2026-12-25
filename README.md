<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-transparent.png">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
  <img alt="NarraLeaf Project" src="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
</picture>

<h1 align="center">NarraLeaf Team</h1>

<h4 align="center">A self-hosted project server for teams using NarraLeaf Studio</h4>

<p align="center"><a href="https://www.narraleaf.com/docs/team">Documentation</a></p>

<p align="center">English | <a href="README.zh-CN.md">简体中文</a></p>

NarraLeaf Team is a self-hosted project server for teams working in NarraLeaf
Studio. One organization runs one server, on its own network or in a container
it controls. There is no hosted service and no account to register.

Team holds the projects a team works on together, issues the identity Studio
signs in with, and answers the permission question behind every access to a
project's repository. Authors reach it from Studio, and Team also serves its own
web console for projects, reviews, collaboration and administration. Whoever
runs it can use that console or the `nlteam` commands, from a terminal on the
server or from any machine that has signed in to it.

## Features

- **Projects.** A project is a repository on this server and a row in its
  registry. Project names are 1 to 64 characters of letters, digits, dots,
  hyphens and underscores and must start with a letter or digit. Studio lists
  projects, creates them and opens them; the server records who created each
  one and answers for it.
- **Accounts and tokens.** Every account is made by an operator. Studio signs in
  through OAuth with PKCE or the device flow, receives a token, and presents it
  on every connection. Disabling an account or revoking its tokens takes effect
  on the next call.
- **Access decisions.** Every project has members with a role: owner, editor,
  reviewer or viewer. Editors can be limited to story, characters, assets, UI,
  localization or config. Every repository access is checked against the account
  that asked, and the outcome is recorded.
- **Team documents and versions.** The server is the authority for a team
  project's current documents. Studio sends intent, Team applies it with the
  same kernel Studio edits with, numbers the result, and lets an offline window
  replay its work on reconnect. Any two revisions compare; restoring one is
  another version.
- **Collaboration and production.** Comments beside lines and assets, to-dos,
  reviews, approvals, asset locks, discussions, notifications, builds, share
  links, localization, glossary, voice, roadmaps and webhooks.
- **A web console.** Projects as the server holds them, files, versions,
  comments, reviews, to-dos and administration in English, Chinese and Japanese,
  on a desktop or a phone. The console provides the primary project, review
  and administration workflows.
- **Management.** Accounts, policies, settings, signing keys, storage,
  backups, archive and the audit record are managed over the same authenticated
  connection Studio uses, so a server is administered from anywhere its operator
  has signed in from.
- **One directory.** Everything a server owns lives under one path: the accounts,
  the projects, the signing keys, the certificate authority and the repository
  store. Back up that directory and the server is backed up.
- **Container image.** `linux/amd64`, with the version-control binaries already
  unpacked. Nothing is downloaded on first start.

## Documentation

- [Running a Team server](https://www.narraleaf.com/docs/team) on
  narraleaf.com.
- [Deployment](docs/operations.md), the ports, the certificate and every command
  in full.
- [Security](docs/security.md), what a server protects and what it does not.
- [Architecture](docs/architecture.md) and the [protocol specification](docs/protocol.md).
- [Internals](docs/internals.md) and [contributing](docs/contributing.md), for
  work on Team itself.
- [Changelog](CHANGELOG.md), and [security policy](SECURITY.md).

## Running a server

This takes Docker and nothing else: no checkout, no Node.js, and nothing
downloaded on first start. Write this `compose.yaml`, changing
`team.example.com`, in both places, to the name people will reach the server by:

```yaml
services:
  team:
    image: ghcr.io/narraleaf/team:1.2.0
    restart: unless-stopped
    environment:
      NLTEAM_HOSTNAME: team.example.com
    extra_hosts:
      - "team.example.com:127.0.0.1"
    ports:
      - "54080:54080"
      - "41337:41337/tcp"
      - "41337:41337/udp"
    volumes:
      - team:/var/lib/nlteam
volumes:
  team:
```

`extra_hosts` lets the programs in the container reach the server by that name.
Without it, a server behind some routers can neither read nor write a project.

```sh
docker compose up -d
docker compose logs team
```

### First setup

1. Find the `/console/setup` line in the log. It holds an address and a setup
   code of eight characters. The code is new on every start and stops working
   once the first account exists.
2. Open `https://<hostname>:54080/console/setup` in a browser. The browser shows
   a certificate warning first, because Team issues its own certificate by
   default. In the certificate's details, select the issuer, `NarraLeaf Team CA`,
   compare its SHA-256 fingerprint with the one
   `docker compose exec team nlteam status` prints, and continue when they match.
3. Enter the setup code, make the administrator's account, and name the team. A
   password has ten characters or more.

The first account can also be made without a browser:
`docker compose exec -T team nlteam init ada < admin-password`. `admin-password`
is a file holding that password and nothing else; delete it afterwards. Team
reads it from standard input because a password given as an argument stands in
the process list and in the shell history.

### Where things are done after that

| Task | Place |
| --- | --- |
| Accounts, password resets, backups, server settings | Administration, in the web console |
| Making a team project of an existing one | Export it in Studio, then "Import a project" in the web console |
| Comments, reviews, progress, downloading builds | The web console |
| Editing a project, saving and restoring versions | Studio |

Send every member the address they sign in at and the certificate fingerprint;
`docker compose exec team nlteam status` prints both. Send the fingerprint over
something other than the connection it secures.

The same file is `compose.yaml` in this repository, with every option it accepts
written out beside it.

If the organization already holds a certificate for the name people use, Team
presents it and nobody compares a fingerprint. See
[a certificate you already hold](docs/operations.md#a-certificate-you-already-hold).

## Without a container

An installation outside the image needs three things, and refuses to run without
them:

- **Node.js 24 or newer.** Accounts are stored in Node's built-in `node:sqlite`,
  which is available without a flag from version 24.
- **The operating system's `tar`.** Windows has shipped one since Windows 10
  build 17063. Linux and macOS have always had it.
- **64-bit Linux, Windows, or Apple silicon.** These are the platforms the
  version-control server is published for. Any other platform is refused by name.

The package is not published yet, so `nlteam` is built from a checkout:

```sh
git clone https://github.com/NarraLeaf/NarraLeaf-Team.git
cd NarraLeaf-Team
npm install && npm run build && npm link
```

The version-control server is not installed separately: Team downloads the
version it pins on first run, into a per-user cache.

One directory holds everything a server owns, and `--root` names it, or
`NLTEAM_ROOT` does. Every option has a matching environment variable;
[Deployment](docs/operations.md) lists them.

```sh
nlteam up --root /srv/team --hostname team.example.com
```

`up` installs the version-control server, configures it, starts it, serves the
endpoint Studio signs in at, and runs until it is interrupted. Run the rest in a
second terminal.

`--hostname` is a name people will reach this server by. It goes into the
certificate, into the audience of every token, and into the address the server
sends clients to. A server given no hostname issues tokens that work on its own
machine only. The option is repeatable.

```sh
printf '%s' 'the first password' | nlteam init ada --root /srv/team
nlteam status --root /srv/team
```

Two ports must be reachable from an author's machine: **54080**, where people
sign in, and **41337**, where project data is served. The remaining listeners are
between programs on the server machine and are bound to the loopback.

## What an author is given

Three things, and Studio asks the server for everything else:

- **The address**, which is a host and a port: `nlteam://team.example.com:54080`.
  `status` and the startup log write it as an `https://` URL on their `sign in`
  line, and Studio does not take that spelling.
- **An account**, created by `nlteam user create` or from Studio.
- **The fingerprint**, compared once when Studio reports that the server was not
  trusted. A server presenting a certificate the organization already holds
  needs none of this.

```sh
printf '%s' 'their password' | nlteam user create bob --root /srv/team --role authors
nlteam project create harbour --root /srv/team --as ada
```

Each project has members with a role (owner, editor, reviewer, viewer). By
default every account is an editor of every project it was not put in by hand;
`project.default_access` narrows that to viewer or to nothing. An account that should
never hold a password is given a token instead, with `nlteam token mint`; Studio
takes one in place of a username under **Use an access token instead**.

## Commands

| Command | Description |
| --- | --- |
| `nlteam up` | Install and run the version-control server, and serve the sign-in endpoint |
| `nlteam trust` | Print this server's certificate authority and fingerprint, or install it here |
| `nlteam init <name>` | Create the first account, on a server that has none |
| `nlteam login <server> <name>` | Sign in to a server, so this machine can administer it |
| `nlteam logout <server>` | Forget one server's token and its authority |
| `nlteam user create <name>` | Create an account |
| `nlteam user list` | List the accounts |
| `nlteam user disable \| enable <name>` | Stop an account, or admit it again |
| `nlteam user revoke-tokens <name>` | Refuse every token an account already holds |
| `nlteam user grant-admin \| revoke-admin <name>` | Change whether an account may administer this server |
| `nlteam token mint <name>` | Sign a token for an account |
| `nlteam project create <name>` | Create a repository and record it |
| `nlteam project list` | List the projects |
| `nlteam settings list \| set <key> <value>` | Show or change the token lifetimes and this server's name |
| `nlteam status` | Report what this server is running and what it holds |
| `nlteam audit` | Read the record of repository access decisions |
| `nlteam key list \| rotate` | Show the signing keys, or sign with a new one |
| `nlteam key retire <kid>` | Stop publishing one, refusing every token it signed |
| `nlteam backup` | Write a backup of the storage root into its `backups/` directory |
| `nlteam restore <file>` | Put a backup back, with the server stopped |

Most commands take `--root <path>`, the directory the server keeps its files in,
which requires a terminal on the machine it runs on. `login` is the alternative:

```sh
printf '%s' 'the password' | nlteam login team.example.com:54080 ada
nlteam user list --server team.example.com:54080
nlteam settings set token.sign_in_lifetime_seconds 7d --server team.example.com:54080
```

`login` exchanges a password for a token over TLS, pins the certificate authority
the server presented, prints its fingerprint for comparison, and stores both in
this account's configuration directory. `--fingerprint` names the authority to
expect instead, for a deployment that trusts nothing it was not told to.

Most other commands above also accept `--server` in place of `--root`;
`login` and `logout` take the server address as their first argument. `up`, `init`,
`trust`, `backup` and `restore` take `--root` only: they are the recovery path,
and a recovery path that ran over the thing being recovered would be unusable
when it is needed. `trust` is for a machine administering this server from the
command line; Studio needs none of it, because a fingerprint reaches it with the
address and a token carries one of its own. `token mint` reads a password with
`--root` and none with `--server`; options that describe the deployment, such as
`--service-account`, `--as`, non-admin `--role`, `--health-port` and the identity
options, are refused beside `--server`.

`nlteam --help` prints the options for each command.
[Deployment](docs/operations.md) covers the same ground in full.

## Development

The same checkout as [Without a container](#without-a-container).

| Command | Description |
| --- | --- |
| `npm run build` | Bundle the executable and the web console into `dist/` |
| `npm run build:console` | Build the web console alone, into `dist/console` |
| `npm run dev` | Rebuild whenever a source file changes |
| `npm run lint` | Run the linter |
| `npm run typecheck` | Check types without emitting anything |
| `npm test` | Run the test suite once |
| `npm run contract` | Regenerate the published protocol contract |

`npm test` downloads nothing and contacts nothing outside the machine. The suites
that need a real version-control server are skipped unless told where they may
install one. [Contributing](docs/contributing.md) covers the checks and the shape
of a change; [Internals](docs/internals.md) covers how the parts work.

## Status

Team supervises the version-control server, issues identity, holds a team
project's current documents and keeps every open Studio window in step with
them, answers the permission question behind every repository access, and
serves the protocol Studio and the web console use for projects, collaboration
and administration. Upgrading between pinned versions of the version-control
server is not implemented.

## License

MIT, in [LICENSE](LICENSE). Epic Games' terms for `loreserver` and `lorelib` are
kept beside the binaries Team installs.
