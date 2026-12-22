# Protocol

What a NarraLeaf Studio installation and a NarraLeaf Team server say to each
other, on the wire. This is the contract, stated once so that a client written
against it and the server that answers it cannot come to disagree quietly. Where a shape or a name is given
below, it is the one in the canonical contract package, `@narraleaf/team-protocol`,
under [`protocol/`](../protocol/), which the server imports and from which
[`protocol/contract.json`](../protocol/contract.json) is generated. Every shape
here is one the server answers with today, not one it means to.

The whole of it is one protocol carried over two kinds of connection: a little
HTTP, for the two things that have to work before a client has a session, and a
WebSocket, for everything after. Both arrive over one TLS listener, so an
operator compares one certificate and every conversation that follows is over the
connection whose certificate was compared.

## The address a client is given

An author is handed one address, `nlteam://host:port`, and nothing else. That is
not where anything is served, it names a deployment, and reading the discovery
document is what turns it into the URLs a client actually uses. The default port
is `54080`.

That address resolves to a TLS listener bound on every interface. It speaks
HTTP/1.1 for the three things a client needs, the discovery document, the
sign-in route and the WebSocket upgrade, over the same certificate. A deployment
also runs listeners bound to the loopback for its own supervised `loreserver` to
reach: a JWKS document and a gRPC authorization service. A client never speaks to
those, and they are not part of this protocol.

## The discovery document

```
GET /.well-known/nlteam
```

Unauthenticated, and the one request that turns an address into a server. It is
served as JSON, is never cached, and answers `GET` and `HEAD`.

```json
{
  "protocol": 2,
  "name": "team.example.lan",
  "auth": { "required": true, "url": "https://team.example.lan:54080" },
  "data": { "url": "lore://team.example.lan:41337" },
  "capabilities": ["session", "comments", "clients", "live", "overlay", "admin", "password-sign-in", "project-history"],
  "authority": { "sha256": "3D:38:…" },
  "version": "1.1.7"
}
```

- `protocol` is the contract version, `2`. It is the same number the opening
  socket frame carries, so a client is told the same thing before and after it
  connects. A client that reads a number it does not know stops here.
- `name` is what the deployment calls itself, for a list a person reads. It is
  read as each request is answered, so an operator renaming a server over ssh
  reaches the next request rather than the next restart.
- `auth.required` is whether a token is needed to reach the projects. It is false
  only for a server whose storage was brought up with no identity at all, which
  accepts anyone who can reach it; asking such a server's authors for a token
  would be asking for something nobody can issue.
- `auth.url` is where a token is presented, the `https` origin of this same
  listener.
- `data.url` is the remote the repositories live on. A client stores it and shows
  it to nobody: which storage a server runs is a detail, not something a person
  should have to learn and type.
- `capabilities` is described under [Capabilities](#capabilities).
- `authority.sha256` is the fingerprint of the authority this endpoint's
  certificate chains to. It lets a client that has already trusted this server
  recognize the machine answering. It proves nothing on its own, it arrives over
  the connection it describes, and is treated as a label rather than as evidence.
- `version` is the server's own build, for a support conversation rather than for
  a decision.

Unknown fields are ignored, never refused. A client must ignore a field it does
not know, and a server must not begin requiring a field it did not previously
require.

## Signing in

```
POST /api/studio/v1/sign-in
```

The only route this server serves, and the one that takes no token, because it is
where a token comes from. It takes a username and a password and mints the same
token the server's own tooling would, claim for claim, so that an operator can
hand a person a username and a password instead of a token through a chat window.

Everything else an author does is a method on the session below. Any other
address under `/api/studio/v1` is a `404`, and a client must never discover what
a server can do by trying one, the capability list is what that is for.

The request is a JSON object, `{ "username": …, "password": … }`, at most four
kilobytes. On success it answers `200` with the token and the account it belongs
to:

```json
{ "token": "…", "account": { "username": "ada", "displayName": "Ada", "email": "ada@example.lan" } }
```

Every way it can be refused is one status and one sentence, so that whoever is at
the other end learns nothing about which accounts exist: a wrong password, an
account that is not there, one that has been disabled and one that belongs to a
machine are all `401` with the same words. A request from another site's page is
`403` on its origin; a body that is too large or not JSON is `400`; and a name
guessed at too often from one place is held off with `429` and a `retry-after`,
its password never looked at. The password is never written to a log.

A client that has a token already does not use this route. It presents the token
as a bearer on the socket upgrade below, and the token's lifetime is the whole of
how long that works, there is no session to sign out of.

## The session

Everything an author does travels on one WebSocket per installation:

```
GET /api/team/v1/socket
Authorization: Bearer <token>
```

The bearer is on the upgrade request, and it is checked before the `101` is
written, a refusal is worth far more to a client as an HTTP status it can show a
person than as a close code on a socket that connected and then did not. A
missing or refused token is `401`; a request that is not a WebSocket handshake
this server speaks is `400`.

Once open, either side may speak. The client makes calls and subscribes to
topics; the server answers calls, acknowledges subscriptions and pushes events.
The caller is identified again out of the token on every call, and on a timer of
thirty seconds besides, so that disabling an account or revoking its tokens ends
its session within that window rather than at the token's expiry.

### Framing

The framing is [RFC 6455](https://www.rfc-editor.org/rfc/rfc6455) in the amount
this protocol uses, and no more.

- Every message is a text frame carrying JSON. A binary frame is refused with
  `1003`.
- No extensions are negotiated; a client that offers one is answered without it,
  and a reserved bit set on a frame is a protocol error.
- A frame from a client must be masked, as the specification requires of a client.
- A message may total at most **128 KiB**, fragments included. One larger is
  refused with `1009` on the header that announces it, before any of the body is
  waited for, and what the fragments already held total counts towards it, so a
  frame is judged as part of its message rather than on its own.
- Ping, pong and close are control frames and carry at most 125 bytes. The server
  pings on the heartbeat interval it announced and closes a peer it has not heard
  from for twice that.
- A peer that stops reading is closed with `1008` rather than queued for. Frames
  written to a socket that is not draining stay in the server's memory, and the
  ceiling on one message says nothing about how many of them; a subscriber that
  cannot keep up is dropped, which delivery here is already weak enough to make
  the right answer.

### The opening frame

Before anything is asked, the server sends one `hello`:

```json
{
  "t": "hello",
  "protocol": 2,
  "server": { "name": "team.example.lan", "version": "1.1.7" },
  "session": "<connection id>",
  "account": { "id": "…", "username": "ada", "displayName": "Ada", "operator": false },
  "methods": ["projects.list", "…"],
  "capabilities": ["session", "comments", "clients", "live", "overlay", "admin", "password-sign-in", "project-history"],
  "serverTime": 1737936000000,
  "heartbeatMs": 30000
}
```

`protocol` is the same number the discovery document carries. `account` is the
person the session is, so that a client can show whose comments are its own
without parsing a token it is told to treat as opaque; `operator` says the
account may administer the server, and is not a permission over any project.
`methods` is every method this build answers and `capabilities` is described
below, a client checks either before it asks. `serverTime` lets a client say
"two minutes ago" without trusting its own clock, and `heartbeatMs` is how often
each side should expect to hear something.

### Calls

A call names a method and carries an id the client chose. The id is echoed on the
one frame that answers it, which is exactly one of a `result` or an `error`.

```json
{ "t": "call", "id": 1, "method": "threads.create", "params": { … } }
```

```json
{ "t": "result", "id": 1, "value": { … } }
```

**Every method answers with an object.** A method that has nothing to report
answers with `{}`, never a bare `null`, so that `result.value` is always an
object rather than a value a client has to tell apart from a handler that built
no body. A session holds at most 64 calls in flight at once.

Every write accepts an optional `clientId`, and repeating a write with the same
one is safe: the key is `(account, method, clientId)`, so a write that arrives
twice, the same client, the same id, over a socket that dropped between the
request and the answer, returns the row it already made rather than a second
one, and a repeat announces nothing on any topic.

**A server remembers an id for a day and no longer.** That is what a retry
takes, with a night's margin on it; past that a client sending the same id again
is not repeating itself, and the call is made. An id is a way of saying "this is
the call I already sent", not a name reserved for ever.

### Errors

A call that is not answered is refused with a coded frame:

```json
{ "t": "error", "id": 1, "code": "not-found", "message": "…" }
```

The message is English, for a log; the sentence a person reads is written by the
client, in their language, from the code. The codes are the whole vocabulary of
failure:

| Code | Means |
|---|---|
| `unknown-method` | This build has no such method. A client that read `methods` never sees it. |
| `bad-params` | The parameters were not the shape the method takes. |
| `not-found` | The thing named is not on this server. |
| `refused` | The caller may not do that. |
| `conflict` | It would collide with something already there. |
| `unavailable` | True now and perhaps not in a moment, a repository not read yet, or a content server that would not complete a call. |
| `unauthenticated` | The token is no longer good; reconnecting will not help. |
| `internal` | Something nobody planned for. The message is kept off the wire. |

### Subscriptions and events

A client asks to be told when something changes by subscribing to a topic. The
acknowledgement carries the topic's sequence as it stands:

```json
{ "t": "subscribe", "id": 2, "topic": "project:abc/threads" }
```

```json
{ "t": "subscribed", "id": 2, "topic": "project:abc/threads", "seq": 7 }
```

Subscribing validates; unsubscribing never fails. A well-formed topic whose
project or room is not on this server is `not-found`; a topic that is not a shape
this server publishes is `not-found`; but dropping a topic that was never held is
a success, because a client tidying up should not have to know what it still
holds. A session holds at most 64 topics at once.

An event names its topic and carries a sequence and a payload:

```json
{ "t": "event", "topic": "project:abc/threads", "seq": 8, "payload": { "kind": "thread-created", "thread": { … } } }
```

Delivery is deliberately weak. The sequences live in the server's memory and
start again at nought when it restarts, and events are never queued or replayed.
A client compares each sequence with the last it saw, and **anything other than
exactly the next number means read the collection again**, a gap, or a restart,
both mean the same thing and both have the same answer. A client too slow to read
may be dropped, because dropping it is correct: it reconnects and re-reads.

### Closing

A clean end is a WebSocket close of `1000`. When the server ends a session
itself, it first sends a `bye` saying why, because a close code is two bytes and
cannot tell a token that expired from a server that is shutting down, only one
of those is worth reconnecting into at once:

```json
{ "t": "bye", "code": "unauthenticated", "message": "…" }
```

The close code that follows names the reason, so that a client author has
something to fix rather than a goodbye that reads as clean:

| Situation | Close code |
|---|---|
| A normal end, or a `bye` for any non-authentication reason | `1000` |
| A frame the protocol does not allow | `1002` |
| A quota, an in-flight cap or a topic cap reached | `1008` |
| A token refused or revoked, after `bye{unauthenticated}` | `1008` |
| More queued for a peer than the server will hold, because it has stopped reading | `1008` |
| A message over the ceiling | `1009` |

## Capabilities

One vocabulary, carried the same way by the discovery document and the `hello`
frame, so a client is told the same thing before and after it connects. It is
derived from what the build actually serves and from what the deployment is set
to, rather than written down, so a module left out of a build takes its capability
with it, and a capability is never announced by a server that cannot answer it.

| Capability | What it means |
|---|---|
| `session` | The socket exists. Everything else on it implies this, including the project list, one project's detail and the member list, which are methods gated by `session` rather than capabilities of their own. |
| `comments` | Threads and comments anchored in a project. |
| `clients` | Which installations are connected, and what each has open. |
| `live` | Live sessions: rooms on a project, for finding installations and broadcasting to them. |
| `overlay` | Data attached to a project at a revision, which never enters the repository. |
| `admin` | This server's own state, its accounts, settings, keys, decisions and health, may be read and changed over the socket, by an operator. |
| `password-sign-in` | A username and a password may be exchanged for a token, before any session. This names the sign-in route above. |
| `project-history` | A project's revisions may be read a page at a time, through `projects.history`. Present only where the server has a reader that can page one, a build without one answers an empty page, which is not the same as a project with no revisions. |
| `blobs` | A live session's files may be put down on this server and collected from it, over `/api/team/v1/blobs/{project}/{transfer}`. The one capability that is about bytes rather than about a call: the socket carries sixteen kilobytes a message, and a file is not a message. Present only where the build has somewhere to put one. A team project's asset files travel the same way. |
| `documents` | This server is the authority over team projects' documents: edits are `doc.intent` calls, applied here with Studio's kernel and published on `project:{project}/doc`; history versions are snapshots this server commits. Present only where the server holds the project authorities. |

A client decides what a server can do from `capabilities` or from `hello.methods`,
never by probing for a `404`.

### Capabilities a deployment can close

Most of what a server announces follows from its build. Five names do not.
`comments`, `live`, `overlay`, `clients` and `blobs` are the coordination plane,
everything on this server that is a remote-collaboration service, and an operator
may decide that their deployment holds projects and is administered and is not a
place people work together. The setting is `server.collaboration`, which is `open`
or `closed`, and on a closed deployment:

- the five are absent from the discovery document and from the `hello` frame, and
  every method under them is refused, to everybody, operators included. An
  operator has no use for `live.say`, and an exception for them would be a hole in
  a switch whose whole purpose is that there is nothing on the other side of it.
- the blob addresses are refused as well, and that is a separate check rather than
  a consequence of the capability going quiet. They are HTTP rather than methods,
  and they admit an installation this server currently knows to have the project
  open, an installation that announced itself before the switch keeps that
  standing until its socket closes, so nothing about the capability list or the
  methods would have stopped it collecting a transfer it had already agreed. The
  route reads the setting as it stands at the moment of the request.
- `projects.list`, `projects.get`, `projects.history`, `members.list`,
  `projects.create`, `projects.forget` and `projects.delete` are refused to
  anybody who is not an operator: what is on this server becomes its operators' to read and to change.
  Those are `session` methods, and `session` cannot be withdrawn, a server
  answering the socket has it, so this is a refusal per call rather than a
  capability that disappears. The refusal says what happened and names the
  setting, because the account it refuses has done nothing wrong and would
  otherwise read it as a server that is broken. The two writes are in the list
  because a closed server that still let an ordinary account make a project on it
  would be accepting collaboration, and accepting a write whose result the same
  account then cannot see.
- everything under `admin` is untouched, and so is the sign-in route. What the
  switch stops is the deployment being worked on, not its being administered, and
  `admin.settings.set` is the way back from it.

The list is worked out when a discovery document is written and when a `hello`
frame is composed, from one source, so a deployment closed over ssh reaches the
next connection rather than the next restart and no client is told one thing
before it connects and another after.

**A session already open was told a list that has since changed, and it is not
withdrawn.** There is no frame that takes a capability back and none is being
invented for this: the methods refuse regardless, because the capability list is
advice and the gate on the call is the authority. So the worst a stale list can do
is lead a client to call something and be refused, which is the ordinary shape of
a refusal and the one thing every client already handles. A new session is told
the truth. A subscription held under a capability that has just been turned off is
left alone as well, those topics carry nothing an account of this server may not
see, and with the methods that publish on them refused there is nothing left to
publish, so the subscription goes quiet by itself.

**Every name here is about the deployment and none of them is about the caller.**
`admin` is where that is easiest to misread: it is announced to every session,
including the ones every `admin.*` method will refuse, because it says this
server has a management surface rather than that whoever is reading it may use
one. That second question is answered in the same `hello` frame, by
`account.operator`. A client draws a management surface from the two together,
the capability says the surface can exist here, the account says whether to draw
it, and folding them into one would leave a client unable to tell "this server
is too old to be administered over the socket" from "you are not an operator",
which are different sentences to show a person and only one of them is about
them.

## Methods

The whole surface, and every name a client may call. All are gated by `session`
unless a capability is named.

On a deployment closed to collaboration, every method under `comments`, `live`,
`overlay` and `clients` is refused to everybody, and `projects.list`,
`projects.get`, `projects.history`, `members.list`, `projects.create`,
`projects.forget` and `projects.delete` are refused to anybody who is not an
operator, see
[Capabilities](#capabilities).

| Method | Capability | What it does |
|---|---|---|
| `projects.list` | `session` | The projects on this server, in name order. Bounded rather than paged: at most a thousand rows, and a shorter answer once they total a mebibyte. `total` is how many there are in all, so a list shorter than `total` was cut. There is no cursor, a client reads this whole, and one that ignored a cursor would quietly take the first page for the server. `mayCreate` says whether `projects.create` would let the caller through (see `project.create_by`). Each row carries the caller's `role`, `mayRemove` (whether `projects.forget` would), and `areas` when the caller is an editor kept to some areas. |
| `projects.get` | `session` | One project: its row, and the project file read out of its repository, the title, the stage, how many scenes and assets. A file the server could not make sense of comes back `readable: false` with a sentence, never a refusal, and so does one whose first clone has not landed. Takes an id or a name. |
| `projects.history` | `session` | A page of one project's revisions, newest first. `limit` defaults to 20 and is capped at 100, and a page also ends once the revisions on it total a mebibyte, whichever comes first, since a revision carries the message it was pushed with and that message comes out of a repository rather than out of a field this server bounds. The cursor is the id of the revision to carry on after, and is absent when there is no page beyond this one. A project the server has no checkout of yet answers an empty page rather than a refusal, which is not the same as a project with no revisions. |
| `projects.create` | `session` | Make a project, or, given a `repositoryId`, register a repository the author already has. Making one asks the content server for the repository and takes the row back if it refuses; registering one asks it for nothing, because the repository already exists under that id. Announces `project-created` on the `projects` topic. The project row carries `role`, the caller's role in it, as every project row does. |
| `projects.forget` | `session` | Take a project off this server's list. The row goes; the repository and every revision in it stay exactly as they were. Only an owner of the project, or an operator, may (anybody else is `refused`); where `project.delete_by` is `admins`, only an operator may. Forgetting a project that is already gone, or one the caller cannot see, answers `{}` rather than a refusal. Announces `project-forgotten` on the `projects` topic and on the project's own. |
| `projects.delete` | `session` | Delete a project for good: loreserver deletes its repository, every branch and revision in it, and the row goes with everything Team kept about the project, freeing its name. `name` is required and must be the project's own, as the caller's confirmation. Without `repositoryId` it names the listed project of that name; with one, the repository of that id, which must carry that name: a listed project, or one taken off the list earlier, whose repository Team looks up by id and deletes only if it carries that name. The same people as `projects.forget` may delete a listed project; only an operator may delete a repository on no list. Answers `{deleted: {name, repositoryId}}`; `not-found` for a name or repository that is not there, `bad-params` where the repository carries another name, `conflict` where a listed project holds the name under another repository, `unavailable` with loreserver's words where it refuses. Announces `project-forgotten` as `projects.forget` does. A `projects.create` refused because a removed project's repository still holds the name is `conflict`, naming that repository as `(repository <id>)`. |
| `projects.members.list` | `session` | Who belongs to one project: `members` (username, display name, role, who gave them it, when), owners first, with `total`, and `role`, the caller's own, which for an operator without a row of their own is `owner`. Any member may ask. A project the caller has no role in is `not-found`. |
| `projects.members.set` | `session` | Give an account (`username`) a role (`role`: `owner`, `editor`, `reviewer` or `viewer`) in a project, adding it if it is not a member. For an editor, `areas` is the list of the project's areas they may change (`story`, `characters`, `assets`, `ui`, `localization`, `config`); `null` or every area means all of them, and leaving it out keeps what the editor had. Any other role ignores it. In place of `role` and `areas`, `template` names one of the permission templates (below); naming both is `bad-params`. An editor kept to some areas does not open the repository, which cannot tell one file from another, and edits through Team. Only an owner, or an operator, may (anybody else is `refused`). Refused when it would demote the project's only owner of its own. Setting the role somebody already has changes nothing and announces nothing. Announces `member-set` on the project's members topic, and `project-access-changed` on `projects` to that account alone. |
| `server.ping` | `session` | Answers at once with `at`, this server's clock in epoch milliseconds, and echoes `sent` when given. What a client times to show its round trip; it reads and writes nothing. The plain HTTP equivalent is `GET /api/team/v1/ping`: a `204` with `x-team-time`, never cached, asking nobody who they are. |
| `projects.discover` | `session` | The projects the caller has no role in (`id`, `name`, `description`), so it can ask to join one. Empty for an operator, who is in every project already. Bounded by `limit` (default 500). |
| `access.requests.list` | `session` | `mine`, the caller's own requests, and `toDecide`, those it answers: for an operator, everybody else's; for an owner, requests about the projects it owns. `project` keeps both to one project; `all` includes decided requests in `toDecide` (otherwise only pending ones); `limit` defaults to 50. |
| `access.requests.create` | `session` | Ask for access. `kind` is `project` (the default) or `creator`. For a project: `project`, and what is wanted as `template` or as `role` (default `editor`) with `areas`; an optional `message` (up to 1000 characters). Refused `conflict` when the caller already holds as much (owners always do), `not-found` for a project that is not there. A second request for the same thing replaces the pending one. For `creator`, leave to make projects: only where `project.create_by` is `creators`; `conflict` where it is `everyone` or the caller is already a creator, `refused` where it is `admins`. Notifies whoever decides (`access-requested`) and announces `access-request` on `projects` to them and the asker. |
| `access.requests.decide` | `session` | Answer a pending request: `id`, `approve` (`true` or `false`), optional `note`. A project request is decided by its owners and the operators, and on approval may grant something else than was asked by naming `template`, or `role` with `areas`. A creator request is decided by the operators alone and puts the asker in `project-creator`. An approval writes the role as `projects.members.set` would, with the same announcements. Notifies the asker (`access-decided`). `conflict` for a request already decided. |
| `access.requests.withdraw` | `session` | The asker takes back its own pending request (`id`). Withdrawing one already decided answers it as it stands. |
| `projects.update` | `session` | Owners only. Change a project's `description`, and who may save (`saveRole`) and restore (`restoreRole`) its versions: `editor` (owners and editors, the default) or `owner`. The name is refused: it is part of the repository's address. Answers the project. |
| `projects.webhooks.list` / `create` / `delete` / `test` | `webhooks` | The project's owners (and operators): the same as `admin.webhooks.*`, held to one `project`. |
| `projects.members.remove` | `session` | Take an account (`username`) out of a project. Owners and operators only, and never the only owner. Removing somebody who is not a member answers `{}`. Announces `member-removed` on the project's members topic and `project-access-changed` to the account removed, and withdraws, at once, every subscription that account's sessions hold on the project. |
| `account.devices.list` | `session` | The devices the caller is signed in on through the browser sign-in: id, the name the device gave, the application, when it signed in and was last used. |
| `account.devices.revoke` | `session` | Sign one of the caller's own devices out (`device`). Every token it holds is refused at once. Another account's device, or one already signed out, answers `{}`. |
| `account.profile.get` | `session` | An account's profile (`username`, or the caller's): display name, bio, `avatarUrl`. |
| `account.profile.update` | `session` | Change the caller's own `displayName` and `bio`. Avatars are uploaded over HTTP (`PUT /api/console/v1/avatar`, console session only) and served content-addressed at `/api/team/v1/avatars/{username}/{sha256}.{ext}` to signed-in callers. |
| `activity.list` | `activity` | A page of what happened, newest first, for an `account` and/or a `project`: commits (read by the refresh pass; the author string is matched to an account where it can be, and is unverified), threads, comments, resolutions, to-dos made and finished. Only rows about projects the caller can see; private rows only to their own account. |
| `activity.heatmap` | `activity` | Per-day counts for one account over the last year, bucketed in the caller's time zone (`tzOffsetMinutes`, as `Date#getTimezoneOffset`). The same visibility as `activity.list`. |
| `todos.list` | `todos` | The caller's to-dos (owned, or assigned in a project they can see), or one `project`'s (shown to the project, plus the caller's own private ones there). `includeDone` defaults to false. |
| `todos.create` | `todos` | Make one: `title`, optional `body`, `project`, `visibility` (`private` default, or `project`), `assignee` (project to-dos only, a member of that project), `dueAt`, `anchor`. Announces `todo-set` on the owner's and assignee's `account:{account}/todos` and, for a project to-do, on `project:{project}/todos`; notifies the assignee. |
| `todos.update` | `todos` | Change one. Its owner may change anything; its assignee only its `status`; a project owner may tidy a project to-do. `null` clears a field. Finishing one records activity. With `status: "done"`, a project's to-do may also carry `doneRevision`, the commit that finished it (Studio sends it when a to-do is ticked off in the commit dialog; the assignee may send it too). It is kept while the to-do stays done and cleared when it is opened again. |
| `todos.delete` | `todos` | Its owner only. |
| `reviews.list` | `reviews` | One `project`'s review requests, or (without one) those the caller asked for or is asked; open and changes-requested ones unless `includeClosed`. |
| `reviews.create` | `reviews` | Ask `reviewer` (a member, not oneself) to review `toRevision` (and optionally from `fromRevision`), with a `title` and `note`. Viewers may not ask. Notifies the reviewer (`review-requested`). |
| `reviews.update` | `reviews` | The reviewer gives a verdict, `approved` or `changes` with an optional `verdictNote`, and may change it; the requester `withdrawn`s or re-`open`s. A new verdict notifies the requester (`review-answered`). The line-by-line part is ordinary threads. |
| `approvals.list` | `approvals` | Where each scene and asset of a `project` stands: `target` (`scene:{id}` or `asset:{id}`), `status` (`draft`, `pending`, `approved` or `changes`), who moved it, when, and their `note`. |
| `approvals.set` | `approvals` | Move one `target` to a `status`, with a `note`. Owners and editors move to `draft` and `pending`, owners and reviewers to `approved` and `changes`, and `changes` needs its `note`. `title` is what the caller calls the scene or asset, for the people told of it. Moving to `pending` notifies the project's owners and reviewers (`review-requested`), a verdict notifies whoever asked (`review-answered`), and both have the target as `ref`. |
| `approvals.history` | `approvals` | Every move of one `target`, oldest first. |
| `milestones.list` | `milestones` | One project's milestones, newest first. |
| `milestones.create` | `milestones` | Put a `name` (unique in the project) on a `revision`. Owners and editors. |
| `milestones.delete` | `milestones` | Whoever named it, or an owner. |
| `admin.documents.status` | `admin` | Operators. Every team project with a log or a saved version: whether its authority is loaded, its `seq`, the `savedSeq` and `savedAt` of the last version, how many `versions`, `logRows` and `prunedThrough`, and for a loaded one the files still owed to a version and the documents it could not read. Also `retainDays`, the `documents.retain_days` setting. |
| `admin.webhooks.list` / `create` / `delete` / `test` | `webhooks` | Operators. `create` takes `url` (http or https, no credentials in it), `format` (`json`, `slack`, `discord`, `feishu`), `events` and optionally `project`, and answers the signing `secret` once. `test` posts one event now and answers the status (0 for no answer). |
| `notifications.list` | `notifications` | The caller's notifications, newest first, with `unread`. Mentions (`@username` in a comment), replies in a thread the caller is in, and to-dos given to them; never about a project they cannot see, never about their own act. |
| `notifications.read` | `notifications` | Mark `ids`, or `all: true`, read. |
| `members.list` | `session` | The accounts on this server, as a name beside a piece of work, in name order. Bounded the way `projects.list` is and for the same reason, with the same `total` and no cursor. |
| `threads.list` | `comments` | The threads anchored in one project, newest activity first, paged. `limit` defaults to 50 and is capped at 200, and a page also ends once the threads on it total a mebibyte, whichever comes first, since a thread carries the comment that opened it and that comment may hold a suggestion, so the count alone would not bound the answer. `before` carries the reader on from the cursor the last page ended with, and the cursor is absent when there is nothing past this page. |
| `threads.get` | `comments` | One thread and a page of its comments, oldest first. `limit` defaults to 50 and is capped at 200, and a page also ends once the comments on it total a mebibyte; `after` carries the reader on from the cursor the last page ended with, and the cursor is absent when the conversation ends there. The thread's own `comments` count is how many there are in all, so a client knows what it holds a page of. |
| `threads.create` | `comments` | Open a thread on an anchor, with its first comment. |
| `threads.reply` | `comments` | Add a comment to a thread. |
| `threads.resolve` | `comments` | Mark a thread resolved, or open it again. Idempotent: resolving a thread that is already in the asked-for state changes nothing and announces nothing. |
| `comments.edit` | `comments` | Change the wording of one's own comment. |
| `comments.delete` | `comments` | Withdraw one's own comment, keeping the shape of the conversation. |
| `clients.announce` | `clients` | Say which installation this is, and what it has open. Announcing an id one already holds is ordinary, it is how a reconnect keeps its place, and an id held by another account is a `conflict`. With a project, `editing` may name the document being edited in anchor terms (`story:<id>`, `ui:<id>`); the instance then carries `editing` and `editingSince` (kept while the same document is announced again), so another client opening that document can say who is in it. A hint, never a lock: nothing is refused because of it. |
| `clients.withdraw` | `clients` | Take one window's presence back. |
| `clients.list` | `clients` | Which installations are connected, optionally on one project. |
| `live.list` | `live` | The live sessions open on one project. A viewer of the project may list rooms and hold a room's topic to watch it; opening, joining, asking to join and speaking are `refused` to them, and a member made a viewer is taken out of the rooms it is in. |
| `live.open` | `live` | Open one, and be its first member. |
| `live.join` | `live` | Join one somebody else opened. |
| `live.leave` | `live` | Leave one. The last one out closes it. |
| `live.close` | `live` | Close one outright, which only its opener may do. |
| `live.say` | `live` | Say something to everybody in one. Kept by nobody. |
| `doc.head` | `documents` | Agree the kernel, and say where a project's documents stand. The caller says which Studio kernel it applies edits with (`kernel`, a whole number); one that does not say is `refused` (a Studio from before this was asked, whose version is unknown, takes that as being offline and keeps its edits). The answer carries the server's `kernel`, `compatible` (whether the two are the same), and `session`, the connection it was agreed on (the `session` of `hello`). Only a `compatible` answer agrees anything, and only for this project on this connection: until then `doc.effects`, `doc.base`, `doc.file` and `doc.intent` are `refused` and nothing on `project:{project}/doc` is delivered to it, and a reconnect, a later call naming another kernel, or a project that cannot be loaded takes the agreement back. Also: the last applied `seq`, the last saved version (`snapshot`: `seq`, `revision`, `at`), `prunedThrough` (the log is cleared up to here), documents that could not be read, `mayEdit` for the caller, and `areas`, the areas the caller may change (all six for an owner, none for a reviewer or viewer). Loads the project's authority. |
| `doc.effects` | `documents` | The applied edits after `after`, oldest first, a page at a time (500 by default, 5 000 at most, a mebibyte at most). A page whose first `seq` is past `after + 1` means the log was cleared: start again from `doc.base`. |
| `doc.base` | `documents` | The files of the last saved version and the `seq` they stand at - what a Studio that does not know where it stands starts from. Without `path`, the list of files; with `path` and `offset`, one chunk of one file as base64 (512 KiB). |
| `doc.file` | `documents` | One file (`path`) as the project holds it now and the `seq` it stands at, a chunk at a time like `doc.base`. A file held only as a note answers its `digest` and either `stored` with the `revision` to read it from or the `transferId` bringing it. How a Studio puts back a file its offline copy collided on. |
| `doc.files` | `documents` | The project documents of one saved version (`revision`), listed or a chunk at a time like `doc.base`: for previewing and comparing a version. |
| `doc.intent` | `documents` | Ask for one edit: `clientId` (idempotency key), `document`, `op`, optional `derived` and, for an edit made offline, `basedOn` (the seq it was written against). Answers `{ kind: "effect", effect }` or `{ kind: "refusal", reason, detail?, conflicts? }`, where `reason` is `rejected`, `nothing-there` or `conflict`. Owners and editors only, and an editor only within their areas: the file the edit reaches decides its area (the story library, stories and variables are `story`; characters; assets and their metadata; UI documents and graphs; localization, voice and the dictionary; anything else, the project file and brand included, is `config`), and an edit outside them is `refused`. |
| `doc.snapshot` | `documents` | Save the project's current state as a version, with an optional `label`. Answers the `revision`, absent when nothing had changed. Owners and editors, or owners only where the project's `saveRole` is `owner`. A version saved this way is recorded as the caller's (`version` activity, the `version` webhook event); one the server saves on its own is marked automatic and is not news. |
| `doc.restore` | `documents` | Put one `revision` back as the current state, itself a step in the log and a new version. Owners and editors, or owners only where the project's `restoreRole` is `owner`. A version changes every area at once, so an editor kept to some areas may not restore one. |
| `overlay.list` | `overlay` | A page of what is attached to one project, newest change first, and what the server last read its head to be. `limit` defaults to 500 and is capped at 2 000, and a page also ends once the records on it total a mebibyte, whichever comes first, since a record's body may be 64 KiB and the count alone would not bound the answer. `before` carries the reader on from the cursor the last page ended with, and the cursor is absent when there is nothing past this page. `total` is how many the project holds in all, whatever this page or a narrowing left out. |
| `overlay.put` | `overlay` | Attach something, or replace something one attached before. A project holds at most 20 000 records; past that a new one is `refused`, in a sentence naming `overlay.drop` as the way back under. Replacing a record already there is never refused, since it adds none. |
| `overlay.drop` | `overlay` | Take one's own record off again. |
| `admin.users.list` | `admin` | A page of this server's accounts, newest first. Each carries the groups it is in, whether those make it an operator, whether it is disabled, and when its tokens were last refused, which is more than `members.list` says, and deliberately so. `limit` defaults to 50 and is capped at 200. |
| `admin.audit.list` | `admin` | A page of the decisions this server has been asked to make, newest first. `limit` defaults to 50 and is capped at 200. |
| `admin.settings.list` | `admin` | Everything this server keeps in its settings, which rows may be changed, and, on the rows that have a default behind them, whether the value was chosen or that default is answering for it. Answered whole rather than paged: the rows are a literal in the server rather than a query, so there is nothing for a cursor to be a cursor over. |
| `admin.keys.list` | `admin` | The signing keys this server holds, published and retired, newest first, and which of them signs. The public half of each and nothing else. Bounded rather than paged, the way `projects.list` is: at most a thousand rows, with `total` beside them, so a list shorter than `total` was cut. Unlike the settings this list grows, it is however many times a server has rotated, and a retired key is kept rather than deleted, and the two surfaces that read it read it whole, so a cursor would be a bound only for whichever client learned it. |
| `admin.server.status` | `admin` | What this server is, what it can reach, and how much of each thing it holds. Worked out when somebody asks and kept briefly; the answer carries the moment it was worked out and how long one is kept, so a client shows "as of" rather than implying it is live. |
| `admin.users.create` | `admin` | Make an account from a username and a password, optionally with a display name, an address, and `operator: true` to put it in the admin group. Answers with the account. A name already taken is a `conflict`; a username, a display name or a password this server will not store is `bad-params`, carrying the sentence that says what each may be. A display name is at most 128 bytes, which is a bound on the token that will carry it rather than on the column it is written to: a name past it would be sent in an `authorization` header the account then cannot open a connection with. Announces `user-created`. |
| `admin.users.disable` | `admin` | Stop an account being issued anything, and refuse the tokens it already holds. Answers with the account. Idempotent: one already disabled is answered and nothing is announced, and its token epoch is not moved a second time. Announces `user-disabled`. |
| `admin.users.enable` | `admin` | Let a disabled account sign in again. Tokens minted before it was disabled stay unrenewable. Idempotent, and announces `user-enabled`. |
| `admin.users.grantAdmin` | `admin` | Put an account in the admin group. Idempotent, and announces `user-granted-admin`. |
| `admin.users.setCreator` | `admin` | Put an account in (`creator: true`) or take it out of the `project-creator` group, which is who may make projects where `project.create_by` is `creators`. Idempotent, and announces `user-creator-set`. |
| `admin.users.revokeAdmin` | `admin` | Take one out again. Idempotent, and announces `user-revoked-admin`. **Refused for the last operator**; see below. |
| `admin.users.revokeTokens` | `admin` | Refuse every token an account already holds, without disabling it. Answers with the account, whose `tokensInvalidatedAt` is the moment. Never a no-op, which is why it is worth a `clientId`. Announces `user-tokens-revoked`. |
| `admin.tokens.mint` | `admin` | Mint a sign-in token for an account without knowing its password, to be handed to the person. Answers with the account, when it expires, and the token, **shown once and kept nowhere**. A repeat under the same `clientId` mints nothing and answers without a token. Refused for a disabled account. Announces nothing on any topic. |
| `admin.settings.set` | `admin` | Change one setting, named by the `label` the settings list gives it, to `value`. A lifetime takes the words the row shows, `7d`, or a bare number of seconds. Answers with the row as the list carries it. A row that is not editable is `refused`; a label this server has not got is `not-found`. Announces `setting-changed`, and nothing when the value was already that. |
| `admin.keys.rotate` | `admin` | Generate a signing key and sign with it from now on. Every key that is not retired goes on being published, so a token signed a second ago still verifies. Answers with the key list as `admin.keys.list` carries it, the same ceiling and the same `total`, and announces `keys-rotated` carrying that. |
| `admin.keys.retire` | `admin` | Stop publishing the key named by `kid`, which **refuses every token that key signed**, here and anywhere else verifying against this server's JWKS. The opposite of rotating and not a stronger version of it: whoever held one of those tokens signs in again. The key's file is kept, so `total` does not move and the row stays on the list as `retired`. **The key that signs is refused**, in a sentence saying to rotate first, retiring it would refuse the token the call arrived on and leave nothing able to sign a replacement. Retiring the last key that was only verifying is not refused: it is what somebody does about a key they believe has got out, and the cost is the point. A `kid` this server has never held is `not-found`; one already retired is answered and nothing is announced, as with every idempotent write here. Answers with the key list exactly as `admin.keys.rotate` does and announces `key-retired` carrying it. |

### Permission templates

A template is a named grant every Team and every Studio knows by the same id,
listed in the contract as `permissionTemplates`: `owner`; `editor` (every area);
`writer` (story, characters); `artist` (characters, assets, UI); `translator`
(localization); `engineer` (UI, config); `reviewer`; `viewer`. A grant that
matches none is shown as custom. Templates are words for grants, not a stored
thing: a member holds a role and areas, whichever way they were given.

### Administering a server

`admin.brand.set` (`accent`: `#rrggbb` or `null`) sets the team's accent colour;
the logo is uploaded by an operator over HTTP (`PUT /api/console/v1/brand/logo`,
console session, PNG/JPEG/WebP up to 512 KiB) and served to anybody at
`/api/team/v1/brand/logo/{sha256}.{ext}`. Both appear in the discovery document
as `brand: { accent?, logoUrl? }`, which the console and Studio draw. The web
console's administration pages (accounts, project members, brand and settings,
signing keys and the decision log, server status) are built on these methods and
the rest of the family below.


The `admin` family is refused to anybody who is not an operator, and the check is
made **on every call** rather than when the session opened. That is not
belt-and-braces: this server's whole claim about revocation is that it takes
effect at once rather than at expiry, and a session that decided this once would
leave an account demoted an hour ago still administering until it happened to
reconnect.

**Every write answers with the record it changed**, never with an
acknowledgement, so a panel updates the row it is already holding instead of
re-reading a page to find out what it did. **Every write takes an optional
`clientId`** and is done at most once under it, keyed by the account, the method
and that id together, one id reused across two methods is two writes rather than
one, and one reused a day later is a fresh write rather than a repeat. **A write
that changed nothing announces nothing**: enabling an account that is already
enabled is the state that was asked for.

**The last operator cannot be removed over this protocol.** Demoting the only
account that can administer this server, or disabling it, is refused: it would
leave a server nobody could put right over the session. The refusal names the way
back, `nlteam user grant-admin` or `nlteam user enable`, run on the machine that
holds the storage root. The command line is the rescue plane, and is deliberately
allowed to do what this one will not.

**A management subscription does not outlive the operator who took it.** A topic
is judged when it is subscribed to, and an account demoted afterwards keeps a
perfectly good token, so the check is made again on every call the session
makes, and on its revalidation timer for a session making none. The window for a
silent one is **thirty seconds**. Each topic taken back is said on that topic as
an ordinary event, `{ kind: "subscription-withdrawn", topic, why }`, and to that
session alone: the sequence does not move for the operators still listening, and
the session stays open and keeps everything else it subscribed to.

**A project subscription does not outlive the account's role in it.** The same
check, made the same way, takes back every `project:{project}…` topic from an
account that no longer has a role in that project, with the same event. Taking
somebody out with `projects.members.remove` also asks that account's sessions to
check at once, so for that path there is no window at all. A project that was
forgotten is not withdrawn this way: it has already said `project-forgotten`.

### Anchors

Where in a project something is attached is an **anchor**: `{ document?, element?, revision? }`,
three strings the server stores, indexes on and hands back, and **never parses**.
`document` is a path as the client writes it, `element` is the client's id for a
row or an element inside that document, and `revision` is what the repository
stood at. That the server never reads them is what lets the two halves ship on
separate schedules: a client that begins anchoring to a new kind of thing needs
no server release.

The clients agree on a vocabulary among themselves, so that a thread written in
one shows in the other:

| What | `document` | `element` |
|---|---|---|
| A story row | `story:<storyId>` | `<sceneId>/<blockId>` |
| A blueprint node | `ui:<blueprintId>` | `<graphId>/<nodeId>` |

Studio writes its row comments to these threads whenever the project is on a
Team server (pushing local ones once each, with their local ids as client ids,
and pulling the server's), and keeps `editor/story-comments.json` as the
offline copy; the web console reads and writes the same threads. A viewer of a
project reads its threads and may not write in them (`refused`).

## Topics

A topic is a string a client subscribes to. Every one has a publisher; a name the
server never publishes on is refused rather than left waiting.

| Topic | When it fires |
|---|---|
| `projects` | The list of projects on this server changed. Each event goes only to the accounts it concerns: `project-created` and `project-forgotten` to the project's members and the operators, `project-access-changed` to the one account whose role changed, `access-request` (a request made, decided or withdrawn) to its asker and whoever decides it. The sequence moves for everybody, so a session left out sees a gap and may read the list again. |
| `project:{project}` | One project's row changed, or the server read its repository again. |
| `project:{project}/threads` | A thread or comment in one project changed. |
| `project:{project}/overlay` | An overlay record on one project changed. |
| `project:{project}/clients` | An installation opened or closed one project. |
| `project:{project}/live` | A live session on one project opened, changed or closed. |
| `project:{project}/members` | Somebody was given a role in one project, had it changed, or was taken out. |
| `project:{project}/todos` | A to-do shown to one project was made, changed or removed. |
| `account:{account}/todos` | One of the account's own to-dos changed. Held by that account only; anybody else's is "not found". |
| `account:{account}/notifications` | A notification arrived, or some were read. Held by that account only. |
| `live:{session}` | Something was said inside one live session. Kept by nobody. |
| `project:{project}/doc` | A team project's documents moved: `doc-effect` (an applied edit, with its `seq`), `doc-snapshot` (a version was saved: everything up to `seq` is in `revision`) or `doc-reset` (a version was restored: bring the documents to `revision` and carry on from `seq`). A gap in `seq` is read back with `doc.effects`. |
| `admin/users` | An account was made, disabled, enabled, given or denied administration, or had its tokens refused. Operators only. |
| `admin/settings` | A setting of this server changed. Operators only. |
| `admin/keys` | This server rotated its signing keys or retired one; the event carries the whole list either way, so a client that replaces what it holds does not have to tell the two apart. Operators only. |
| `admin/refusals` | A decision this server was asked to make was **refused**. Operators only. |

The people on a server are read on demand, through `members.list`, rather than
watched on a topic: that list is a name beside a piece of work, and what moves it
is an account being made, which `admin/users` already says.

`admin/refusals` is named for what it publishes rather than for the collection it
belongs to, and that is the design rather than a shortening. A decision is
recorded on the path that answers every repository access, thousands in an
afternoon of one team working, so a topic firing per decision would push more
frames than the rest of this protocol together, to say something a panel could
only act on by re-reading a page it already holds. **An allowed decision is
published nowhere.** A client that wants the whole log pages `admin.audit.list`,
and has to: the sequence on that topic counts refusals, not rows.

## Project files

Not part of the socket: two read-only HTTP routes on the same listener, for the
web console's viewers. Signed in by a console cookie or a bearer token; any role
in the project may read, and a project the caller has no role in is a 404.

```
GET /api/team/v1/projects/{project}/tree/{revision}          {revision, files: [{path, size}], total}
GET /api/team/v1/projects/{project}/raw/{revision}/{path…}   the file's bytes
```

`{revision}` is a revision id or `head`. A revision id's answers are
`immutable`; `head`'s are `no-cache` and carry `x-team-revision` naming what it
resolved to. Team never interprets the bytes: the console reads them with
`@narraleaf/project-view` (`project-view/` in this repository). A path is looked
up in the revision's own tree, never joined onto a directory. JSON, text,
common image, audio, video and font types are served as themselves; anything
else is an attachment. Asset bytes, which Studio stores without an extension
under `assets/content/`, may be asked for as a type with `?as=png` (that
directory only, types on the list only). Every file answer carries `nosniff` and
`Content-Security-Policy: sandbox`, so nothing committed to a project can run
in this origin. Files over 32 MiB are refused with 413.

## Limits

Every limit is in the contract, so that a client can know it rather than discover
it by being refused.

| Limit | Bytes | Bounds |
|---|---|---|
| `anchorField` | 512 | Each field of an anchor. |
| `commentBody` | 8 192 | One comment. |
| `suggestion` | 65 536 | What a suggestion carries. |
| `overlayBody` | 65 536 | One overlay record. |
| `livePayload` | 16 384 | One thing said in a live session. |
| `docIntent` | 98 304 | One edit to a team project, as JSON: its document address, operation and derived entries. |
| `instanceField` | 256 | Each field describing a client installation. |
| `pageBytes` | 1 048 576 | The rows on one page of any list this server answers with, weighed as the whole of what a client wrote into each, a comment's body and the suggestion beside it, an overlay record's body and its anchor. A page ends at this or at its count, whichever comes first, and its first row goes on it whatever it weighs. |
| `answerBytes` | 2 097 152 | The largest answer a server composes, derived from the limits above: a page of rows, the one row a page admits beyond its budget, and the fields around them that are not weighed. It is what a client sizes its reader from, a reader smaller than this refuses an answer the server it is talking to built. One answer stands outside that working-out: a page of a project's history is weighed like every other page, but the one row a page admits beyond its budget is a commit message read out of a repository, so one revision pushed with a very long message is one answer past this figure. |

Two transport ceilings sit above the per-field limits: a WebSocket message a
client sends may total **128 KiB**, and an HTTP request body, the sign-in
route's, at most **4 KiB**. Both are refused before they are read in full. What
a server sends back is bounded by `answerBytes` instead, which is the larger of
the two directions: a call is one client's sentence, an answer is a page of
rows.

## Versioning

`protocol` moves only when a field an older client relies on stops meaning what
it meant. Adding a capability, a method, a topic, an event kind or an optional
field is additive and does not move it, which is why a newer server answers an
older client without either being rebuilt. A client that finds a `protocol` it
does not know refuses the server rather than guessing at frames.

The number is `2`. It moved to `2` while Team had never been released and the
only client shipped in step with it, so the change cost nobody a migration. That
justification does not return: once Team is released, a further breaking change is
made by negotiation rather than by moving this number under a client's feet.


## Webhooks

An operator can have the server post its events to a URL: `commit` (new
revisions since the last refresh pass, never the first pass's backfill),
`thread`, `todo-assigned`, `todo-done` (project to-dos only), `review-requested`,
`review-answered`, `milestone` and `version` (a history version saved by hand
or restored; automatic snapshots post nothing, and `commit` is never sent for a
revision the project authority wrote). A webhook for a project hears only that
project; one with no project hears all of them. A project's owners manage its
own webhooks with `projects.webhooks.*`.

Each delivery is one POST with `content-type: application/json`,
`x-nlteam-event` and `x-nlteam-signature: sha256=<hex>`, the HMAC-SHA256 of the
body under the webhook's secret. A `json` body is
`{ event, project: { id, name }, summary, actor?, ref?, at }`; the chat formats
are those services' incoming-webhook shapes carrying `[project] summary`.
Redirects are not followed, a delivery gets five seconds, and a failure is
recorded on the webhook (`lastStatus`, `lastAt`) and not retried.

`projects.history` carries `version` beside each revision the project authority
wrote: `label?`, `auto`, `savedBy?`, `participants` (usernames whose edits it
holds) and `seq`. The commit itself is under the account the server reads as,
so its author says nothing about who did the work. Edits are counted in the
activity as `edit` rows, one per account per project per stretch of work (edits
within half an hour of each other), with `count`.

The console's file routes also take `current` as the revision: the documents
and whole files the project authority holds now, and the last saved version for
everything else.

To-dos carry a `kind`: `task`, `asset` (asks for a file for the row it is
anchored to; the assignee may set `asset` when finishing it), `translation` or
`voice` (with a `locale`). The last three belong to a project.
