# Security

What a NarraLeaf Team server protects, whom it protects it from, and what it
leaves unprotected. For what Team is, see [Architecture](architecture.md). For
how the parts are put together, see [Internals](internals.md). For running a
server, see [Deployment](operations.md).

## Which plane a question belongs to

The four planes in [Architecture](architecture.md) are the frame. Each has one
rule about who is trusted on it, and the four rules differ.

**The content plane** is a project's bytes, and Team is not on it. Version
control is the version-control server's, spoken as `lore://` on port 41337, and a
Studio installation clones and pushes against it directly. Team answers whether
the token in front of it may reach a given repository. A question about the
confidentiality or integrity of what people write is a question about who holds
an account on this server and about the version-control server. No project byte
passes through Team.

**The coordination plane** is one authenticated WebSocket per Studio
installation. It is the largest surface here, and the one where a ceiling
matters: everything on it is memory this server allocates and rows this server
keeps, at somebody else's request.

**The management plane** is that same socket and that same token, separated by
whether the account behind the call is in the `admin` group. It is not a second
port, a second certificate or a second credential, and adds no attack surface of
its own. What it adds is a check, and when that check is made is what this server
claims about withdrawing access.

**The rescue plane** is off the protocol and is guarded by access to the storage
root. `up`, `init`, `trust`, `backup` and `restore` take `--root` and never `--server`. Whoever holds
that directory holds `<root>/keys/`, and whoever holds the signing keys can issue
a token for any account on the server, and can create the account first with
`nlteam user create --root`. The file modes below do not protect anything from
them.

## Two decisions that read as gaps

Both are decisions rather than omissions, and a deployment is planned around
them.

**Access is per project.** Each project has members, each with a role: owner,
editor, reviewer or viewer. Owners and editors who hold every area open the
repository; editors kept to some areas, reviewers and viewers do not, and read
the project through Team instead. The version-control server was measured not to
tell reading from writing — anybody it lets open a repository can push to it — so
a role that may not write is a role that may not open it. An operator owns every
project. A new project starts with its creator as owner and every other account
as editor, and a new account starts as an editor of every project, so a server
upgraded to this behaves as it did before until somebody narrows a project.
An owner changes who belongs with `projects.members.set` and
`projects.members.remove`; a project always keeps at least one owner of its own,
and somebody taken out loses their subscriptions to it at once, not at their next
call. Events about a project — it being made, forgotten, or its members
changing — are told only to its members and the operators.

A project somebody has no role in is, to them, not there: it is missing from the
list, and every method and topic about it answers "not found" rather than "you
may not". `members.list` still gives every account on a server the username,
display name and recorded email address of every other.

The four-digit code a live session is joined by is not a secret either. Ten
thousand values is a range an account with a role in the project could work
through. The code lets somebody join without knowing whose room they are looking for; it does
not keep anybody out.

**Archiving, removing from the list and permanent deletion are separate acts.**
A project owner or an operator may archive a project; it becomes read-only and
is omitted from default project lists until restored. `projects.forget` removes
the registry row while the repository stays in the store with every branch and
every revision; the threads and comments attached to that row are removed by
cascade, and nobody can open the project afterwards because a repository with
no row is not one of this server's projects. `projects.delete` removes the
repository, the row and the records that depend on it permanently. Who may
remove or permanently delete follows `project.delete_by`: `owners` (the default)
allows a project owner or an operator, and `admins` restricts it to operators.
An operator alone may delete a repository that is on no project's list.

The version-control server asks Team before it makes a repository and before it
deletes one, and does neither when Team refuses. It asks on the listener every
client reaches and with no credential of its own, passing on the authorization
of whoever called it, so the same two calls can be made by hand by anybody with
a token. They are held to the rules the protocol has. A repository is deleted
only for an account that may delete the project. The repository of a project is
made only for the account that made the project, or an operator. A repository
this server did not ask for is made, and put on its list, only for an operator;
and one that is no project of this server is deleted for nobody this way, since
`projects.delete` is how an operator deletes it.

Every question the version-control server asks names a repository by its id,
and it is answered from the id alone. A project may be given any name a name may
be, the id of another repository included, and holds nothing of that repository
by it.

It is recovered with `nlteam project create <name> --repository <id>` against the
repository that never moved. See
[Removing a project from the list](operations.md#removing-a-project-from-the-list),
including the part that matters: the repository id is not recoverable from
anything left on the list once the row has gone.

## What the trust rests on

### One listener, one certificate, one fingerprint

Everything a client says to this server arrives on port 54080 behind one
certificate: the discovery document, the sign-in route, the socket upgrade, the
blob addresses and the gRPC authorization service the version-control server
calls. The certificate is issued by an authority this server generated for itself
on first run into `<root>/tls/`. The authority lasts ten years and the endpoint
certificate 397 days.

Nothing inside the connection establishes that trust the first time. `nlteam
trust` prints the authority's SHA-256 fingerprint and changes nothing.
`--install` puts it into the current user's trust store rather than the
machine's.

That step exists for one client: Studio's version-control library builds its
chain against the host's own trust store and offers nowhere to pin a certificate.
Everything else pins. `nlteam login` probes the endpoint with verification off,
sending no application data, keeps the authority it was shown, and refuses if
that server later presents a different one. `--fingerprint` states what to expect
in advance. Studio keeps the same bytes and passes them with verification on.

`authority.sha256` in the discovery document is a label rather than evidence: it
arrives over the connection it describes.

An organization that supplies its own certificate for the name people use removes
this step. See
[A certificate you already hold](operations.md#a-certificate-you-already-hold).

### What the listener holds a connection to

Most of what arrives on that port has presented nothing yet, so these limits are
on the connection and not on the caller.

A connection that sends nothing is closed after ten seconds, and a TLS handshake
is given thirty. A request sent in the clear is told to use TLS and closed, on a
deadline that sending slowly does not move. An HTTP/1.1 connection with no
request in progress is closed after a minute; one that became a Team session is
kept by that protocol's own heartbeat instead. A gRPC call on which nothing moves
for two minutes is cancelled. The listener holds 2048 connections at once, and
one HTTP/2 connection 100 calls.

A message that arrives in pieces, on a gRPC call or on the socket, is put
together at a cost that follows its length however small the pieces are.

This process has no handler of last resort for an error nobody caught, and that
is deliberate: carrying on after one is carrying on in a state nobody reasoned
about. It also means that anything thrown inside the listener ends the server for
everybody, so each thing a connection can cause is fenced where it happens. A
request whose address cannot be read is answered 400. A fault while one request
is answered ends that request. An upgrade that is refused, or reset by the other
end, closes that socket. A call the client has already abandoned is not answered.
A file sent as an answer is closed when the answer ends, however it ends.

### A token is verified on every call

The check runs on each call, on each subscription, and on a thirty-second timer.
It verifies the signature against a published key before reading a claim, then
the issuer, the audience and the expiry, and then asks the database two questions
the token cannot answer for itself: whether the account is still present and not
disabled, and whether the token was signed before that account's access was
revoked. Every repository access goes through the same pair.

Disabling an account or revoking its tokens is refused on the next call rather
than when the token would have expired. A thirty-day sign-in lifetime is not
thirty days in which a revoked account keeps working.

What this does not cover is the repository token, which is presented to the
version-control server's data plane rather than to Team. That is why it lives
fifteen minutes.

Fifteen minutes is a bound only while that token cannot become the other one. A
repository token says what it is (`use: "repository"`) and is refused wherever a
sign-in is presented: the socket, every HTTP route that takes a bearer, and both
exchanges. The questions the version-control server forwards about a caller are
the only place it is taken, because what that server forwards is this token. The
token this server's own reader signs the version-control library in with is
marked too (`use: "reader"`): the exchanges take it and nothing else does, so the
session file the library keeps under the storage root opens no session as
anybody.

An exchange never answers with a token that outlasts the one it was shown. A
sign-in therefore ends when what the person was issued ends, and is renewed by
signing in or by a refresh token, which is where a copy is noticed.

### A management subscription does not outlive its operator

The `admin` family is refused to anybody not in the group, checked on every call.
A subscription is the case a per-call check alone cannot cover: an account
subscribes, is demoted afterwards, and the token it holds is untouched by that.
Every `admin/*` topic is therefore taken back from a session whose account is no
longer an operator. A session making calls loses them on the next one; a silent
session loses them on the next revalidation, and thirty seconds is the whole of
that window.

Each topic taken back is reported on that topic to that session alone. The
session stays open and keeps everything else it asked for.

### Two network doors take a password, held as one

`POST /api/studio/v1/sign-in` answers a token, and is where Studio's password
sign-in and `nlteam login` go. `POST /api/console/v1/sign-in` answers a session
cookie, for the web console. Both run the same check (`checkSignIn` in
src/web/studio.ts) under the same limiter and the same refusal, so neither is
the weaker door.

Checking a password is the most expensive thing this server does for somebody who
has presented nothing: scrypt at OWASP's 2026 parameters, N = 2^17, r = 8, p = 1,
about 128 MiB and a few hundred milliseconds. An unknown username costs the same
as a known one, because it is verified against a decoy hash derived once per
process. That is what stops the account list being enumerated, and it means an
attacker needs no valid account to spend it.

Whether an account is disabled is checked after the password. Learning that a
name exists but is disabled is learning that the password was right.

Every refusal answers one sentence, the same for a wrong password, an account
that is not there, one that is disabled and one belonging to a machine, and is
held half a second before it is answered. A request whose `origin` names another
site is refused outright; the console's door also refuses one with no `origin`,
because what it answers is a cookie and its only client is a browser. An origin
is this server's when its scheme, host and port all are.

An account locked after wrong passwords gets that same sentence, here and
through single sign-on and the directory, and only the server's log says it is
locked: a door that said "locked until" would be saying the name exists. The
limiter counts an IPv6 caller by its /64, since one machine is handed a whole
one. Thirty-two password checks may be waiting at once, and the next caller is
answered 429 instead of joining them.

A second-step code is asked for at the same two doors. One presented from
inside a session, to turn the second step off or to read the recovery codes, is
held to the same limiter and counts towards the same lock.

### A console session

The console session is implemented in `src/identity/websessions.ts`. The cookie is
`__Host-nlteam=…; Secure; HttpOnly; SameSite=Lax; Path=/`: a page's script cannot
read it, and the `__Host-` prefix makes a browser refuse it unless it is Secure,
host-only and on `/`. The database holds the SHA-256 of the cookie, never the
cookie. A session ends after seven days unused and thirty days in any case; it
also ends when the account is disabled or its tokens are revoked, because the
session records the account's `token_epoch` when it began. Sign-out deletes the
row.

The socket accepts the cookie in place of a bearer, and only on an upgrade whose
`origin` is this server: a browser attaches cookies to a WebSocket handshake any
site can start, and the origin is the one header such a site cannot set. Pages
of the console are served under a policy that admits nothing but this origin —
no inline script, no third-party anything — because they render text other
people wrote.

On HTTP/2, which browsers negotiate on this port, a request reaches gRPC only if
it says `application/grpc`; everything else reaches the same handler HTTP/1.1
does.

### Studio signs in through the browser

The OAuth flow is implemented in `src/identity/oauth.ts` and `src/web/oauth.ts`. Team is an OAuth 2.0
authorization server for one public client, `narraleaf-studio`: authorization
code with PKCE (S256 only) to a loopback redirect by IP on any port (RFC 8252;
`localhost` and anything not loopback are refused), and the device flow
(RFC 8628) for a Studio that cannot open a browser on its own machine.
Approving happens in the console, behind the console session and a same-origin
check; an error about the client or the redirect is shown, never redirected, so
the endpoint is not an open redirector.

What Studio receives is the token it always received, plus a refresh token.
Every token issued this way carries a `grant` claim naming one signed-in
device, both exchanges carry it through, and Team refuses a token whose grant is
revoked — so signing a device out (`account.devices.revoke`, or an operator's
`admin.users.revokeTokens`) is immediate and touches no other device. Refresh
tokens are single use and rotated; a spent one presented again, however long ago
it was replaced, revokes the grant for both holders. Codes, refresh tokens and device codes are stored as SHA-256
hashes. Codes live five minutes and are deleted on the first redemption attempt,
right or wrong.

Revoking an account's tokens, using a reset link for it, or disabling it ends
everything that could still become a session: its console sessions, its devices,
an approval nobody has redeemed yet, and its API tokens, which are deleted
rather than refused.

### Single sign-on and the directory

An OpenID Connect sign-in finds an account by the subject the provider issued
for it, or, the first time, by an address the provider says it verified. It
never matches on a username, and an address the provider does not vouch for is
neither matched nor recorded. When no account matches, one is created only if `sso.oidc_create_accounts` is
on. An account made this way, or by the directory, starts as a member of no
project: the provider decided that somebody may sign in, and which projects they
see is still this server's to say. A project made afterwards treats it as it
treats every account, by `project.default_access`.

The provider's answer comes back to a route nobody is signed in at, so what it
carries is bounded: a thousand sign-ins may be waiting, the oldest goes first
when there are more, and the state travels in a `__Secure-` cookie.

A directory sign-in is an LDAP simple bind as the person, which carries the
password as it was typed. It is sent over TLS or not at all: `ldaps://` from the
first byte, `ldap://` after StartTLS, the directory's certificate checked either
way. A directory that will not encrypt is sent nothing and the server's log says
why. `sso.ldap_plaintext` is for a directory that cannot, on a network the
operator trusts to carry passwords.

### The second step and the networks

`security.require_two_factor`, or the same asked of one account, holds an
account that has not set a second step up everywhere a person does anything:
every method of a session but the ones that set it up, approving a Studio
sign-in or a device, both exchanges, Studio's settings, and the file routes. A
service account is not asked at the exchanges, because nobody signs in to one.

`security.allowed_networks` fences every HTTP route, the socket and both
exchanges, so a token carried outside the networks named is no use from there.
The machine itself is always let in, and so are the health check and the
published signing keys, which a monitor or a verifier asks for and no person
does. The two questions the version-control server forwards are not fenced: they
arrive from that server, about a caller it has already heard from.

### What the web console adds

The session and the cross-site rules are built (above). The rest is the model
the console is held to.
- **Raw file reads.** Files are served out of Team's checkout to members of the
  project only, by a path normalised and then looked up in the revision's tree.
  Types outside a short list are served as attachments, SVG and HTML under
  `Content-Security-Policy: sandbox`.
- **OAuth for Studio** — built, see below.
- **Deep links.** `narraleaf://` links open only servers and projects Studio is
  already connected to, and ask before they do anything.
- **Avatars and logos** are re-encoded by the console, in the browser, before
  they are sent. The server holds no image library and does not decode them: it
  checks the first bytes for one of three formats, holds each to a size, and
  serves them with a type it chose. A picture sent by something other than the
  console keeps whatever metadata it came with. An account changes its picture
  twenty times an hour.

### Requests this server makes for somebody

A webhook, an account's own notification hook and a browser push are all a
request this server makes to an address somebody typed. The host is looked up
once, with five seconds to answer, every address it gave is checked, and the
connection is made to those addresses and no others, so a name that answers
differently a moment later is not reached. A redirect is not followed.

An address inside is refused unless `webhooks.allow_private` is on: loopback,
the private and link-local ranges, and an IPv6 address that carries an IPv4 one
(mapped, NAT64, 6to4), which is judged by the address it carries. With the
switch on, an account that is not an operator is told only whether its hook
worked, never what answered. A failure is said in one of two sentences.

A project has at most twenty webhooks and there are at most fifty for every
project, because each event is posted to all of them. Trying a hook is paced.

### What ends when an account leaves

Losing a role in a project, being disabled and being deleted end what the
account set up there: its share links, its webhooks, the asset locks it holds
and the work assigned to it. Revoking an account's tokens, resetting its
password and disabling it delete its API tokens and the approvals nobody has
redeemed. None of it reaches the two calls under
[The one Team cannot fix](#the-one-team-cannot-fix), which are answered for a
token until it expires: when somebody leaves on bad terms, retire the signing
key as well. Scheduled backups are off until `backup.every_hours` is set; turn
them on.

### A closed server and a limited token

On a server closed to collaboration, an account that is not an operator is
served `server.ping` and the methods of its own account, and nothing else.
The list is checked against the method table at start.

An API token that names its projects has no role in any other, by any route,
an operator's token included: a project outside the list is answered as one
that does not exist.

### What an edit may name

An edit is refused before the kernel sees it when it names the prototype
(`__proto__` anywhere, `constructor` or `prototype` as a key), repeats an
id in a list or names more than 2,520 ids, or puts a file at a path some
machine would read as another file: a reserved Windows name, a trailing dot or
space, a name that differs only in case from a path the project keeps for
something else, or another spelling of a file it already holds. A file or
folder named `__proto__` is refused with the rest. A whole file's
bytes are written at the path the edit addressed, whatever its transfer says,
never into the repository's own folder and never through a symbolic link. A
resent edit is matched by the account that sent it as well as by its id.

From kernel 5 the kernel asks the same of a path itself, so every Studio
refuses what the server refuses, and it asks more: the short name Windows gives
a long one (`GIT~1`), and a spelling a disk would resolve to a document or to
where an asset's bytes are kept. A transfer is an id, a digest and a size and
nothing else, and an asset is made only with a word about where its bytes come
from. What is asked here before the kernel stays, and answers with a sentence
that does not repeat the path.

## Bounds

Every answer this server composes, every buffer it holds and every read it makes
from a disk has a ceiling. Without one, the size of what this server spends is
chosen by whoever is asking, and an authenticated account with a loop needs
nothing else.

They fall into five kinds. Each constant is named in the source and carries its
reasoning beside it.

**What one caller may send at once.** A WebSocket message may total 128 KiB in
at most 1024 fragments, and is refused on the header that announces it rather
than after the body arrives. A sign-in body is 4 KiB. A gRPC request to this
server is 256 KiB and a unary call decodes exactly one; what this server reads
back from the version-control server keeps gRPC's own four mebibytes. A
permission request may name at most sixty-four resources: each id decoded becomes
a lookup, a written row and an RSA-signed claim, and an entry costs two bytes of
the message. A project package is eight gibibytes at most, names at most two
hundred thousand files, and four arrive at once across the server, two from one
account; what a stopped server left half written is cleared at the next start.

**What a server composes in one answer.** Every list this protocol pages carries
a count cap and a byte budget, and a page ends at whichever comes first. The first
row of a page goes on it whatever it weighs.

**What one account may make a server keep.** A project holds at most twenty
thousand overlay records, and the refusal names `overlay.drop` as the way back
under. A server keeps two thousand authorization decisions, dropping the oldest
allowances before any refusal. Thirty-two live sessions are open at once on one
project, and one project has four gibibytes of transfers reserved at once,
counted at reservation rather than on arrival. Every field that reaches a row is
bounded before it gets there.

**What a server reads from a disk it does not own.** Every project on the server
is read once a minute, so a file committed at a path Team looks at is a file this
server allocates once a minute for as long as it runs. Each read is checked
against the size the repository's tree reports before anything is fetched: a
project file past its ceiling is refused rather than decoded, and the story index
and the documents it names share a budget. The authority reads a project
document up to 64 MiB; a larger one stays in the project untouched, as any
document this server cannot read does, and an edit to it is refused. One read on that path has no ceiling
and is listed under [Accepted risks](#accepted-risks).

**How fast, and how many at once.** A name refused repeatedly from one address
waits longer before its password is looked at, doubling from one second to a
ceiling of five minutes after five free attempts. The check is what is held off,
so the right password is not accepted during the wait either. The count is
against the name and the address together, so nobody can lock somebody else's
account out by knowing their name. Two password checks run at once across the
process and thirty-two wait; the next is answered 429. An account asks for
access to one project five times an hour and to twenty an hour in all. The keys directory is re-read at most once per
interval, because a token's `kid` is read before its signature is, so an
unauthenticated caller can ask this server to look for a key it does not hold.

Two ceilings are in the protocol contract, `pageBytes` and `answerBytes`, because
both ends of the wire need the same number. A client whose reader is smaller than
the largest answer refuses what its own server built, and a server that will not
hold that much for one session drops a peer for being sent one.

`DISPLAY_NAME_LIMIT` and `EMAIL_LIMIT`, 128 bytes and 320, are not about screen
space or about the column. Both fields are carried by every token the account is
issued, tokens travel in an `authorization` header, and a header past what will
be sent leaves the account unable to open a connection at all.

## Accepted risks

Five, each with what bounds it. None is a plan to do something later.

**1. The signing keys travel in the clear on the loopback.** The version-control
server fetches Team's JWKS over plain HTTP from `127.0.0.1`, on port 41400. It is
given Team's own certificate authority as its only trust anchor and honors it for
the address it asks about callers at, but the client behind its
`[server.auth.jwk]` setting does not use that anchor: pointed at the HTTPS
listener, version 0.8.6 fails the handshake and exits before serving anything.
The fetch stays on plain HTTP bound to the loopback, and the same two documents
are served on the TLS listener as well. What bounds the exposure is that a
tampered answer would have to come from the machine the version-control server is
already running on. **A deployment that ran the version-control server on another
machine would have to revisit this.**

**2. File modes are a POSIX protection and nothing more.** `team.db` holds a
password hash per account, so it and the two files WAL mode keeps beside it are
set to `0600` on every open, the write-ahead log included. `<root>/keys/` and
`<root>/tls/` are created `0700` and the key files written `0600`. This is a
barrier against other accounts on the same host. It is nothing on Windows, which
has no such bits, where what guards the files is the ACL of the directory the
operator chose. The storage root is given mode `0700` when Team creates it, and a
root that already exists keeps the mode it was made with. None of it defends the
files from whoever holds the storage root.

**3. The asset registers are read unbounded.** Every file matching
`assets/assets.metadata.*.json` is fetched out of a project's latest revision on
the once-a-minute pass, with no check against the size the tree reports. The
project file and the story documents beside it are both refused before they are
fetched; these are not. The path is a pattern a collaborator can match with a file
of any size. It is the one read on that path without a ceiling.

**4. Threads and comments have no per-project ceiling, though overlay records
do.** An authenticated account may add rows to `threads.create` and
`threads.reply` without limit. What one page weighs and what one row may be are
both bounded; how many rows a project accumulates is not. What limits the damage
is that both are refused on a deployment closed to collaboration, that the rows go
with the project row on cascade, and that the account behind them is named on
every one and can be disabled. `clients.list` has a smaller version of the same
shape: it answers whole, bounded only by however many sessions are open times
sixteen instances of bounded fields.

**5. A commit message is read before it can be weighed.** A page of a project's
history is weighed like every other page, and the row that overruns is admitted by
the same rule that admits the first row of a page whatever it weighs. A revision
carries the message it was pushed with, and that message comes out of a repository
rather than out of a field this protocol bounds. One revision pushed with a very
long message is one answer past `answerBytes`.

## The one Team cannot fix

Version 0.8.6 of the version-control server treats `RepositoryMetadataGet` and
`RepositoryMetadataSet` as **authenticated but not authorized**: any token it
accepts can read and write the metadata blob of any repository on that server.
That includes a token issued to an account which has since been disabled and
whose token has not yet expired, because these two calls do not come back to ask.

There is no point at which Team could intercept it. Team is not a data-plane
proxy: every byte between Studio and the version-control server goes direct, and
the only calls Team makes are `RepositoryCreate`, `RepositoryGet` and
`RepositoryDelete`. The version-control server decides for itself which of its
own methods put a question to the authorization service, and for these two it
puts none. This is a property of the storage a deployment runs: the
version-control server asks about both from 0.9.0 on, and Team runs 0.8.6.

Two things narrow it.

**Time.** `token.sign_in_lifetime_seconds`, thirty days unless a deployment has
chosen otherwise, is the only bound on how long a token an account no longer has
stays usable for this one call. Every other repository access asks Team about the
account and is refused at once. Shortening the setting shortens the window and
costs everybody a more frequent sign-in.

**Key retirement.** Rotating does not close it: `nlteam key rotate` makes a new
key the signing key, and every key that has not been retired goes on being
published. Retiring a key stops it being published and refuses every token it
signed, everywhere Team is asked, and on these two calls as well because the
version-control server verifies against the same JWKS. Everyone signs in again.

```sh
nlteam key retire <kid> --root /srv/team
nlteam key retire <kid> --server team.example.com:54080
```

The key that is signing is refused on both paths. Rotate first, then retire the
key that used to sign. Retiring the last key that was only verifying is not
refused: that is the act somebody performs about a key they believe has been
exposed. See [Key retirement](operations.md#key-retirement).

## Reporting a vulnerability

Report privately through GitHub's security advisory form on
[NarraLeaf/NarraLeaf-Team](https://github.com/NarraLeaf/NarraLeaf-Team/security/advisories/new).
Do not open a public issue for a vulnerability.

See [SECURITY.md](../SECURITY.md) for what to include and what to expect.
