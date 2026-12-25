# Changelog

## [1.2.0]

**Upgrade Studio and the server together.** This server applies edits with
Studio kernel 5. A Studio on kernel 4 does not sync a team project's documents
with it, and a Studio on kernel 5 does not sync with an earlier server: the two
would apply the same edit differently. Files and versions are still read. A
client on an incompatible kernel shows that it is offline and keeps changes on
this machine.

The web console has fewer pages and says more on the ones it kept. Nothing is
removed from a server's data, and no method of the protocol is gone.

### _Features_

- **One page for what waits for review.** A project's Reviews page lists the
  scenes and assets submitted for review and the versions somebody asked about,
  each with what changed since the last verdict. An asset opens on its own page
  with where it is used and who holds it, and assets can be searched.
- **Submitting for review tells people.** Submitting a scene or an asset
  notifies the project's owners and reviewers, and the verdict notifies whoever
  submitted it. The webhook events `review-requested` and `review-answered` go
  out for these as well. Both used to say nothing.
- **All of a project's comments on one page**, and a link that reaches the line.
  A search result, a mention, a reply and a watched scene open the story at the
  line they are about. The shortcut is shown as Ctrl on Windows and Linux.
- **One switch for pushes, one address for the summary.** The notification
  settings are two rows. A kind of notification switched off before stays off
  and is listed, with a button to turn it back on. Giving a Feishu or Slack
  address starts the daily summary, which used to stay off until it was chosen
  separately.
- **A project is imported with a display name**, filled in from the file name,
  beside the project name, which is 1 to 64 characters of letters, digits, dots,
hyphens and underscores and must start with a letter or digit. The import has a
  button in the sidebar and on an empty home page.
- **The backup page says how the last scheduled backup went**, and the storage
  page includes the projects' content and history.

### _Changes_

- **A path is shared as a file only if every machine reads it as the same
  file.** The kernel now asks this itself, of the path as Windows and macOS
  would resolve it: no short name Windows gives a long one (`NOTES~1.TXT`), no
  name kept for a device (`aux.ts`), no colon, no trailing dot or space, nothing
  a disk that ignores case would read as a folder a project leaves out
  (`Dist`, `.Git`), as a document or as where an asset's bytes are kept. A
  file already in a project at such a path stays in its repository and is no
  longer carried between Studios; rename it to share it again.
- **A file's area is read without regard to case.** `Editor/story/notes.txt` is
  in the story area, and a member kept to some areas is held to that.
- **An asset is made only with a word about where its bytes come from**: a
  transfer, another asset, or the trash. An edit that says anything else, or a
  transfer part that does not say which file of the asset it is, is refused
  with the reason.
- **A whole file's transfer is its id, its digest and its size.** An edit whose
  transfer carries anything more is refused. One already in a project's log is
  not applied when the project is next opened, and owes no bytes.
- The checks page is gone: Studio checks a project, and it checks more. The
  blueprint viewer, asking for access, account policies, single sign-on, API
  tokens, the audit log and project templates are no longer in the menus. What
  is set up with them stays in force. Account policies, single sign-on and the
  audit log are reached from the end of the Server page; API tokens from the end
  of the personal Security page.
- Server settings show the five a new team needs, with the others under More
  settings, at the end of the Server page.
- A member's part in a project is one choice, instead of a role, a template and
  a list of areas side by side. Roles and what they allow are unchanged.
- A project is archived or deleted for good. "Remove project", which kept the
  name taken, is no longer offered; `projects.forget` stays.
- A translation made from an older version of a line no longer counts as done.
  The voice list has a line and whether it has audio, and its CSV has an `audio`
  column in place of `status`, `take` and `note`. The milestone page has a name,
  a date and a version.
- Studio's settings are backed up from Studio. The console downloads or deletes
  the copy it holds and no longer uploads one.
- An account is no longer locked by hand; disable it instead. An account locked
  after wrong passwords can still be unlocked.

### _Fixes_

- **Projects saved by Studio 2.0 can be read in the console.** Its stories
  carry a newer format number, which the console refused, so the story, its
  statistics and the script export were empty for every such project.
- **People and versions have names.** The history and the activity showed an
  account's id as the author of a version. They show the person, an imported
  package is by whoever imported it, and versions are called by their name or
  time instead of a hash.
- **A refusal is said in the console's language, with the reason.** First setup
  checks the setup code, the username and the password on the step where they
  are typed.
- **Dates follow the language chosen in the console**, not the browser's.
- **A saved version is in the project's history at once.** The history is read
  out of a copy of the repository that was brought up to date once a minute,
  and Studio asks for it as soon as a version is saved. The version was not
  there yet, and the list in Studio went on without it until the project next
  changed, as if nothing had been saved. The copy is now brought up to date
  before the first answer after a version is saved.
- **A replaced asset is saved with its new content.** An asset's file is named
  by the asset's id, so replacing an image puts new bytes where the old ones
  are. A version saved afterwards left the file alone for already being there
  and held the new record over the old bytes: the people online when it was
  replaced had the new image, and everybody who cloned the project, or was
  brought back to that version, had the old one. The bytes that arrive are now
  written over a file that differs from them. A project saved in that state
  stays as it is until the asset is replaced again.
- **A file's bytes are the ones sent last.** A file that came as a transfer was
  written into the next version after everything else, whatever had been said
  of its path since. A file sent again inside a later edit, or removed, before
  that version was saved came out as the transfer; an asset replaced twice
  came out as the first replacement when its transfer was the slower. An edit
  that gives a path its bytes, or removes the file, now stands over every
  transfer named for that path before it.

## [1.1.7]

Every server should upgrade. A file whose path differed from an existing file's
only in its capitals could be put into a project, and the existing file was
then removed for everybody: a Studio on Linux does this by saving a file.

### _Fixes_

- **A project holds one spelling of a file.** A whole file could be put at a
  path that differed from an existing file's only in its capitals (or in how an
  accented letter was composed). That is two files to the server and one on
  every Windows or macOS machine following the project: the second landed on
  the first, and a Studio that then found one file where it was told of two
  sent the difference back as deletions, removing the file for everybody. Such
  an edit is now refused, and says the file goes at the path as the project
  spells it. The file as spelt is written and removed as before, and so is
  either file of a project that already held both.
- **No file or folder of a project is named `__proto__`.** The check that
  keeps the prototype's name out of an edit now reads the parts of a whole
  file's path as well.

## [1.1.6]

A server on which accounts are not members of each other's projects should
upgrade: there a project could go unread and its edits unsaved as versions.

### _Fixes_

- **A project is read and saved as an account that may open it.** The server
  reads every project for itself and saves its versions, and it did both as
  whichever account the version-control library happened to pick. Where that
  account had no role in a project (accounts that are not members of each
  other's projects, on a server where a new account does not join every
  project), the project showed as unreadable and its edits were not saved as
  versions. A version was also recorded as saved by the wrong account. Each
  project is now read and saved as its creator while they may open it, then a
  member who may, then an operator. Versions already saved keep the name they
  were saved under.

## [1.1.5]

**Every server should upgrade.** On every earlier version an account of the
server could delete a project's repository, with every version in it, by
knowing the repository's id.

### _Fixes_

- **Any account could delete any repository it knew the id of.** The
  version-control server asks Team before it deletes a repository and deletes
  nothing when Team refuses. Team said yes to everybody: it kept its own row
  when the account behind the call could not have deleted the project, so the
  project stayed on the list with nothing behind it. An account with no role in
  the project, asking the version-control server directly, was enough. A
  repository is now deleted only for an account that may delete the project,
  and one that is no project of this server only through `projects.delete`.
- **Any account could make a repository on the version-control server
  directly**, under any name and any id, the id of a project whose repository
  had gone included. The repository of a project is made for the account that
  made the project or an operator, and one this server did not ask for only for
  an operator.
- **A project named after a repository's id opened that repository.** A project
  taken off the list keeps its repository, and whoever then made a project with
  that repository's id for a name was let into it, history and all. Every
  question about a repository is answered from the id alone.

## [1.1.4]

A security review of everything since 0.1.0. What an operator or a member will
notice is under Changes; `docs/security.md` has the rules and the reasons.

**Back up before upgrading, with the server stopped.** The database moves to a
new schema on the first start, and 1.1.3 does not open it afterwards: a backup
is the only way back.

### _Changes_

- **A directory password is sent encrypted or not at all.** An `ldap://`
  address is upgraded with StartTLS and its certificate checked before the
  password is sent. A directory that offers neither is refused until
  `sso.ldap_plaintext` is turned on.
- **Single sign-on finds an account by its subject or a verified email, and by
  nothing else.** A locked account is refused there as it is at the password
  door, and an account made by single sign-on or the directory starts in no
  project.
- **A sign-in ends when it says it does.** A token exchanged for version
  control no longer outlives the one presented, a repository token is not
  accepted as a sign-in, and a refresh token works once. Studio renews a
  browser sign-in by itself; one made with a password asks again after
  `token.sign_in_lifetime_seconds`.
- **Two-step sign-in and `security.allowed_networks` hold everywhere a token
  is used**: approving a Studio sign-in or a device, both version-control
  exchanges, Studio's settings and the file routes.
- **Revoking an account's tokens, resetting its password or disabling it
  deletes its API tokens.** Leaving a project, being disabled or being deleted
  ends the share links, webhooks, asset locks and assignments the account had
  there.
- **Only an account that may delete a project takes it off the list through the
  version-control server**, and only an operator brings back a repository the
  store already holds or records one this server did not make.
- **A server closed to collaboration serves an ordinary account its own account
  and nothing else.** An API token that names its projects reaches only those.
- **Viewers no longer write overlay records**, a comment is edited only while
  its author may still write, and a live session's code is answered only to
  members of its project. `projects.discover` leaves out the projects the
  caller is in, and asking for access is paced.
- **A project has at most 20 webhooks and there are at most 50 for every
  project.** A webhook, a personal hook and a browser push are sent to the
  address that was checked; one inside is refused unless
  `webhooks.allow_private` is on.
- **The listener holds a connection to limits**: 2,048 connections, 100
  streams on one, ten seconds for the first byte, 256 KiB for a gRPC request.
  Four project packages arrive at once, two from one account.
- **A project document past 64 MiB is not read by the server.** It stays in the
  project as it is.

### _Fixes_

- **One request could end the server.** A request target that could not be
  parsed (`GET //[`), sent by anybody who could reach the port, threw outside
  every handler. It is answered 400, and a fault in one request, upgrade or
  call now ends that one.
- **An edit could write a file anywhere in the server's copy of a project**,
  the repository's own folder included, by naming a path in its transfer. The
  bytes go to the path the edit addressed, and never through a symbolic link.
- **An address inside could be reached through a webhook** by writing it as an
  IPv6 address that carries it, or by a name that answered differently the
  second time it was asked.
- **An edit that named the prototype, or one id thousands of times, reached the
  kernel.** Both are refused.
- **A message that arrived in many pieces cost the square of its length to
  read**, a mail relay's answer and a directory's had no ceiling, and a file
  sent as an answer stayed open when the answer was cut short.
- **A browser's push subscription could be taken over** by another account
  that knew its address.
- **A project's export handed its owner what members kept to themselves**:
  private to-dos and activity, what each member had been told and was watching,
  and the full address of every webhook. Each table now has a rule for what is
  exported, and a table with no rule is left out.
- **CI workflows name actions by commit and hold only the permissions they
  use.**

## [1.1.3]

**Back up before upgrading, with the server stopped.** The database moves to a
new schema on the first start, and 1.1.2 does not open it afterwards: a backup
is the only way back. On Windows, 1.1.2 cannot take one while it runs.

### _Changes_

- **The console reads well in any team color.** Text on buttons and the brand
  ink follow the accent the team chose, so a pale one no longer leaves white
  text on it. The console's wording was gone over in its three languages.

### _Fixes_

- **A story saved by Studio 2.0 is no longer deleted.** This server could not
  read the story format Studio 2.0 writes, and every version it saved
  left out the stories it could not read, which removed them from the project.
  It reads that format now, and a document it cannot read, whatever the reason,
  stays in the project untouched: an edit to it is refused and says why. A story
  removed by an earlier release is still in the versions before that, and comes
  back by restoring one. A story nobody has edited is kept in the format it was
  in, so an older Studio still opens it.
- **Saving a version or importing a package no longer ends the server.** The
  version-control library was called on threads with too little stack, and on
  Windows the process ended with `0xC0000005`.
- **Stopping the server no longer loses the newest versions.** loreserver writes
  what it was sent up to ten seconds later, and was stopped without waiting for
  it; a repository made in those seconds could not be opened again. It writes
  within a second now and is given the time to, so stopping takes about three
  seconds longer. If the machine itself goes down in that second, the server
  finds at the next start that its newest version is missing and saves the edits
  again from its log.
- **A server that stopped halfway through saving a version saves it again.**
  The half-saved version was taken for the project's latest, and its edits were
  gone the next time the server's own copy was made again. The first start
  after upgrading makes each project's copy once more, and saves any such edits
  that are still in the log (thirty days by default).
- **A backup can be taken on Windows while the server runs.** It failed on the
  lock loreserver holds on its stores, which is left out now.
- **Studio can show and compare a version's documents again.** `doc.files`
  failed for every request.
- **A failed package import cleans up after itself, and nothing else.** The
  package is checked before a name is taken for it, and only the import's own
  empty project is let go of. When the answer is lost on the way, the console
  asks to look at the project before trying again.
- **The builds and attachments of a project deleted for good are removed even if
  the server stops first.** What is left to remove is written down and tried
  again.
- **A backup that fails does not push out an older one, and a restore that fails
  puts back what was there.** The archive is checked before anything is moved.
- **An exported project has all of its comments**, replies and suggestions
  included, in order.

## [1.1.2]

### _Changes_

- **A project can be deleted for good.** Removing a project only takes it off
  the list: its repository stays in the store, history and name with it, so a
  new project under that name was refused with loreserver's `ALREADY_EXISTS`.
  "Delete for good" in a project's settings has loreserver delete the
  repository and every revision in it, removes everything Team kept about the
  project, and frees the name. It asks for the name to be typed, and is for the
  same people as removing (`project.delete_by`). The method is
  `projects.delete`.
- **A name held by a removed project says so.** Making a project under such a
  name is refused with the repository's id, and the console's package import
  offers to bring the old project back or, for an operator, to delete it for
  good. Removing a project now says that its name stays taken.

### _Fixes_

- **A failed package import no longer leaves its name taken.** The import took
  the project it made back off the list, which left an empty repository holding
  the name; it now deletes the project for good.

## [1.1.1]

### _Changes_

- **A team project can be made from a Studio project package.** The console's
  Projects page has an "Import a project package" button: choose the `.nlspkg`
  that NarraLeaf Studio's File › Export Project writes, name the project, and
  the server makes it and puts the package's files in as its first version.
  This is now the way a local project becomes a team project, since Studio no
  longer uploads one from the project's window. The package is streamed to disk
  and copied file by file, up to 8 GB, and is taken only by an empty project;
  a package that is refused takes the project made for it off the list again.
  The route is `PUT /api/team/v1/projects/{project}/package`, for the project's
  owners.

## [1.1.0]

### _Changes_

- **Operators are told when a newer Team is out.** The server asks GitHub for
  the newest release tag at start and twice a day, and the console's home page
  shows operators the new version with links to the release and to the upgrade
  steps. Nothing is installed by itself. `--no-update-check` or
  `NLTEAM_UPDATE_CHECK=false` turns the asking off for a server that must not
  reach the internet. A console page left open across an upgrade offers a
  reload.
- **The console wears the team's logo as its tab icon** once an operator has
  uploaded one, and the Studio entries show NarraLeaf's own leaf.

### _Fixes_

- **Assets imported during a live session open in a fresh clone.** The server
  wrote an asset's bytes under their content digest, while Studio reads them
  under the asset's id, so a copy cloned afterwards listed those assets as
  unreadable. They are written where Studio looks, and a model bundle's files
  can no longer name a path outside their asset.

- **An `http://` address on the sign-in port is redirected, not dropped.** A
  browser given `192.168.1.100:54080` with no scheme asks for `http://`, and
  the port, which speaks only TLS, closed the connection without a byte: the
  browser showed `ERR_EMPTY_RESPONSE` and the log filled with failed
  handshakes. A plaintext request is now answered with a temporary redirect
  (307) to the same address over `https://`.

## [1.0.5]

### _Changes_

- **The sign-in port is 54080 by default, not 41402.** It is still the one port
  that carries sign-in, the web console and the session Studio holds, so the
  console is now at `https://<host>:54080/console/`. A server started without
  `--auth-tls-port` moves to it on upgrade, and every address an author saved
  names the old one: keep `--auth-tls-port 41402` (or `NLTEAM_AUTH_TLS_PORT`)
  to stay where it was, or hand authors the new address. `compose.yaml`
  publishes 54080; a deployment that copied the old file publishes 41402 and
  needs the same change.

### _Fixes_

- **No keychain dialog on macOS.** Team kept the key for its own Lore sessions
  in the login keychain and rewrote it on every sign-in, so a server whose
  process the keychain did not recognise stopped at a system dialog and Studio
  read it as offline. The key now sits in `<root>/credentials` beside the
  sessions. An operator who set `LORE_AUTH_PATH` or `LORE_AUTH_STORE` keeps
  their own.
- **Restoring a backup works in a container, and from the root's own
  backups.** `restore --force` renamed the storage root aside and recreated it,
  which a mounted volume refuses and which lost an archive kept under that
  root's `backups/`. It now moves what was there into
  `<root>/before-restore-<time>/` inside the root, reads the archive from where
  it went, and leaves those directories out of later backups. In a container,
  restore with `docker compose run --rm team restore <file> --force` while the
  server is stopped.

### _Documentation_

- The deployment guide covers backups and restoring, in Docker as well, the
  browser setup page for the first account, the per-project default access,
  the web console, and the port change on upgrade from 1.0.0.

## [1.0.0]

Team holds a team project's current state, gives each project its own members
and roles, and carries the work a team does around a project. A web console
reads all of it in a browser.

### _Projects held by the server_

- **Team is the authority for a team project's documents.** Studio sends what it
  means to change; Team applies it with the same kernel Studio edits with,
  numbers the result, and tells every window that has the project open. A window
  that was offline replays what it did on its next connection.

- **Every connection agrees the kernel first.** A client names its kernel version
  in `doc.head`. Until the two agree, that connection gets no document methods
  and no document events, so a Studio built against a different kernel stays
  offline instead of writing documents the other side reads differently. Studio
  says which version each side has.

- **A first follow keeps unsaved local work.** Before a window adopts the
  server's version, Studio records what it had not saved in local history. If
  that save fails, the window stays offline with the work intact.

- **Versions, compare and restore.** Any two revisions compare; a restore puts a
  project back to a revision and is itself a version. Work in a team project is
  credited to the person who did it, and Team commits and pushes from its own
  working copy.

### _Access_

- **Access is per project.** Each project has members, each an owner, editor,
  reviewer or viewer. A project somebody has no role in is, to them, not there.
  Presence, live rooms and events stay inside the project they belong to.

- **Sign-in grew.** Studio signs in through the browser with OAuth. Two-step
  sign-in, SSO, API tokens, reset links and account policies are on the server.

- **Permission templates, asking for access, and who may make and remove
  projects**, with the areas each editor may change.

### _Working together_

- **To-dos, review requests, milestones and approvals**, with kinds, labels,
  priorities and the revision that finished each one. A viewer's to-dos stay
  private.

- **Activity, notifications, watches, reactions, chat and a discussion area**,
  with email digests and push.

- **Comments beside the line, with pictures; asset locks; where each asset is
  used.**

- **Builds, share links, stats, localization, a glossary, voice, a roadmap and
  templates.**

- **Webhooks**, with their deliveries recorded.

### _Administration_

- **Backups, storage quotas, archive, and audit filters.**

- **Accounts can be deleted, locked and edited.**

### _The web console_

- **A signed-in console at the server's own address.** Projects as the server
  holds them, their files, the workbench, to-dos, reviews, settings and
  administration, in English, Chinese and Japanese, on a desktop or a phone.

### _Upgrading from 0.1.0_

`docker compose pull && docker compose up -d` with the image tag set to `1.0.0`.
The database migrates on start. Operators own every project and every other
account starts as an editor of it, so a server upgraded from 0.1.0 behaves as it
did until somebody narrows a project.

**Team documents sync only with a Studio that agrees the kernel** (kernel
version 4). A Studio without that agreement cannot edit a team project's
documents through this server.

### _Known limits_

- Reading a project's files and versions does not wait for kernel agreement.
  Only document edits and document events do.

[docs/security.md](docs/security.md) records the access model and the accepted
risks in full.

## [0.1.0]

The first release of NarraLeaf Team.

### _The server_

- **One directory holds everything a server owns.** The accounts, the projects,
  the signing keys, the certificate authority and the repository store all live
  under the path `--root` names. Backing up that directory backs up the server.

- **`nlteam up` runs it.** It installs the pinned version-control server,
  verifies it against a recorded digest, writes its configuration, starts it,
  waits for its health check, and supervises it until interrupted.

- **A container image, `ghcr.io/narraleaf/team`.** `linux/amd64`, with the
  version-control binaries already unpacked, so nothing is downloaded on first
  start and a machine with no route to GitHub deploys as well as one with. A
  deployment is `compose.yaml`, `docker compose up -d`, and one command to
  create the first account.

- **Two ports reach the network.** 41402 carries sign-in and the session Studio
  holds; 41337 carries project data over TCP and QUIC. The server's own HTTP
  listener and the version-control health check are bound to the loopback.

### _Identity and access_

- **Accounts, and tokens issued from them.** An operator creates every account.
  Studio exchanges a password for a token and presents it on every request.

- **Every call is identified afresh.** The signature, the issuer, the audience
  and the expiry are checked, and then whether the account is still present, not
  disabled, and holding a token issued after its access was last revoked.
  Disabling an account or revoking its tokens takes effect on that account's next
  request rather than when the token would have expired.

- **`nlteam user disable` and `nlteam user revoke-tokens`** are the two ways to
  take access back, and they are not the same one: the first stops the account,
  the second refuses the tokens it holds and lets it sign in again.

- **`nlteam key retire`** ends a signing key's life, refusing every token that
  key signed. It is the lever for a key believed to have been exposed, and it is
  deliberately not part of rotating.

- **Every repository access is recorded.** `nlteam audit` reads the decisions
  back, newest first, and `--refused` prints refusals only.

### _Working together_

- **Projects.** A project is a repository on the server and a row in its
  registry. Studio lists them, creates them, and copies them to a machine. A
  repository that already exists is recorded rather than created.

- **Comments anchored in a project.** A note attaches to a scene, a row or an
  asset, and travels with the project.

- **Presence and live sessions.** Who else has a project open, and the data
  attached to a session while it runs.

- **`server.collaboration`** closes a deployment to collaboration in one
  setting, leaving it holding projects and being administered.

### _Administration_

- **One protocol.** Everything a running client needs is a method on one
  authenticated session. The discovery document and the sign-in route are the
  only things served over HTTP.

- **`nlteam login`, and `--server` on the commands that support remote
  administration.** A server is administered from any machine that has signed
  in, and what a command prints does not depend on which path it took.

- **`up`, `init` and `trust` take `--root` only.** They are what a server is
  recovered with, and they answer when the protocol does not. `backup` and
  `restore`, added later, also require `--root`.

### _Transport_

- **A server is its own certificate authority.** The authority lasts ten years
  and is compared once, by a person. The endpoint certificate lasts 397 days and
  is reissued without anybody being asked to trust anything again.

- **`--tls-cert` and `--tls-key` take a certificate an organization already
  holds**, which removes the comparison for everybody. The server's own
  certificate continues to be served to the loopback, which is where the
  version-control server asks about callers.

### _Known limits_

- Every account on a server reaches every project on it. There is no per-project
  access.
- Any account may take any project off the list. The repository is untouched.
- Real-time collaboration is not finished.
- Upgrading between pinned versions of the version-control server is not
  implemented.

[docs/security.md](docs/security.md) records these and the accepted risks in
full.
