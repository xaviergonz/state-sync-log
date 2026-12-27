# 7. The server

[Index](./README.md) · Previous: [Offline, persistence and commits](./06-offline-and-commits.md) · Next: [The WebSocket transport](./08-websocket.md)

## Overview

The server side is one class, `StateSyncLogStore`, plus the code of yours that decides who may do
what. The division is strict:

| The store does | The store does not |
| --- | --- |
| Give each transaction of a document the next index | Parse a transaction, or know what a "task" is |
| Keep the head (the snapshot), the log after it, and the blobs of the snapshot | Run `validate`. It does not have it |
| Push new entries to the connections of the document | Know about users, sessions, tokens or sockets |
| Enforce the permissions of each connection, and the size limit of an entry | Decide those permissions |
| Replace the head when a client commits | Check that the new snapshot is right |

Per transaction it does one append and one fan-out. It never holds a parsed document.

What is yours on the server:

- **Authentication**: who is on the other end of a socket.
- **Authorization**: whether that user may read, write or commit a document.
- **The life of documents**: when one is created or deleted, and who owns it.
- **Opening the transport**: an HTTP server, a WebSocket server.

## The store

### `new StateSyncLogStore(options?)`

```ts
import { StateSyncLogStore } from "state-sync-log"
import { StateSyncLogSqliteStoreStorage } from "state-sync-log/sqlite"

// where everything is kept. Without `storage` the store keeps it in memory, and loses it when
// the process ends
const storage = new StateSyncLogSqliteStoreStorage({ path: "docs.db" })
const store = new StateSyncLogStore({
  storage,
  // the biggest transaction accepted, in bytes
  maxEntryBytes: 1024 * 1024,
  // how long a session that does not write is remembered, which is how long a client can
  // stay offline with edits to send (see "Being offline for too long"). 90 days by default
  // (Infinity: never forget a session, so no unsent edit expires; costs one row kept
  // forever per session that ever wrote)
  offlineWindowMs: 90 * 24 * 60 * 60 * 1000,
})
```

Clients need no option to match `maxEntryBytes`: the server tells them the limit when they
connect, and their `update` and `emit` throw `"tooLarge"` for a bigger transaction before
sending anything. Lowering it later does not stop the clients that have bigger edits unsent:
those edits are handed to
[`beforeDiscardLocalChanges`](./06-offline-and-commits.md#being-offline-for-too-long) with the
reason `"tooLarge"`, and the client goes on.

It bounds each transaction, not the state: a long string is stored in pieces of about
4,000 characters (16,385 at most), not in one blob of its size. A 9 MiB string cannot be written in one transaction under a limit of 1 MiB,
but it can grow to that size through [`editText`](./03-editing.md#editing-a-text) edits, and
one already there stays when the limit is lowered.

Two more options, `maxEphemeralStateBytes` and `maxEphemeralStateKeys`, bound the
[ephemeral state](./13-ephemeral-state.md#on-the-server) (cursors, who is here).

Besides these, the server has a few [fixed limits](#fixed-limits) that only a client
written to do harm reaches.

### `store.createDoc<State>(options): Promise<StateSyncLogStoreDoc>`

```ts
const storeDoc = await store.createDoc<Board>({
  initialState: { tasks: [], tags: [], settings: { theme: "light" } },
  docId: "board-1", // optional: a random one is generated. Any well-formed string
  version: 1, // optional: the version of the code that creates it. The state has its shape,
  // and the document requires it from clients
})
storeDoc.docId // "board-1"
```

If there is a document with that id, the promise rejects with a `StateSyncLogError` whose
`code` is `"alreadyExists"`:

```ts
try {
  await store.createDoc<Board>({ initialState, docId: "board-1" })
} catch (error) {
  if (isStateSyncLogError(error, "alreadyExists")) {
    // somebody created it first: use the one there is
  } else {
    throw error
  }
}
```

The id of a deleted document can be given to a new one. Each document the store creates has
an **incarnation** of its own (a random id), so a client of the old document, connected or
opening it from its local copy, does not take the new one for its own: it stops with
`"historyReplaced"`, and the edits it had not sent go to `beforeDiscardLocalChanges`. A client
that opens the id afterwards gets the new document.

Creating a document is the only moment the server handles your state as JSON: it turns it into
the first snapshot. From then on it is bytes, which is why the handle has no state type: `<Board>`
here only checks `initialState`.

### `store.doc(docId): StateSyncLogStoreDoc`

Synchronous, and it checks nothing: it returns a handle even if the document does not exist.
`StateSyncLogStoreDoc` is exported as a type only: a handle comes from `store.doc` or
`store.createDoc`, never from `new`.
It reads nothing from the storage, so it costs nothing to call for every client that connects;
a document that is not there is found out by the first call that needs it, which rejects with
`"notFound"`.

```ts
const storeDoc = store.doc("board-1")
await storeDoc.exists() // true

const missing = store.doc("nope") // does not throw
await missing.exists() // false
await missing.readCommittedState() // rejects with "notFound"
```

### `store.dispose(): void`

Call it when the server stops. It stops the one timer the store has, and closes nothing else:
the storage and the sockets are yours to close.

```ts
process.on("SIGTERM", () => {
  store.dispose()
  storage.close()
})
```

The timer deletes the uploads that nothing kept. A commit uploads the pieces of the state
first; when the client dies before the commit, or a later commit no longer uses a piece, they
are left with an expiry (`blobGraceMs`, 10 minutes by default). Example: on Friday a client
uploads 20 pieces and loses its connection before committing, and nobody else touches the
server. Ten minutes later the store deletes them by itself.

- An upload that takes longer than that is not lost: while the client puts the rest, it renews
  what it has already put (`touchBlobs`) every third of `blobGraceMs`. Keep `blobGraceMs` well
  above what one call of some 256 KiB can take over the slowest link, with the ones it waits
  behind.
- The timer is set only while something is going to expire: a store nobody writes to has none.
- If the process ends before it fires, the next store over that storage deletes what was left,
  one grace period after it starts.
- In Node the timer does not keep the process alive, so a script that forgets `dispose` still
  ends.

## Giving clients access

### `storeDoc.createConnection(options?: { readOnly?: boolean }): StateSyncLogConnection`

A connection to that document. This is the single door between the outside world and a
document, and where it is decided what that client may do.

```ts
storeDoc.createConnection() // may read and edit
storeDoc.createConnection({ readOnly: true }) // may only read
```

<a id="permissions"></a>

| Connection | May | The client |
| --- | --- | --- |
| Default | Read, get pushes, write transactions, commit snapshots | Works as usual |
| `readOnly: true` | Read and get pushes | Finds out when it loads: `getStatus().readOnly` is `true`, `update` and `emit` throw `"readOnly"`, `commit` rejects with `"unauthorized"` |

The server decides, with `access`, which connection the socket gets:

```ts
// server
new StateSyncLogWebSocketServer({
  socket,
  store,
  access: (docId) => ({ readOnly: !canEdit(user, docId) }),
})
```

And the client, which asked for nothing special, finds out:

```ts
// client
const reader = await StateSyncLogDoc.load<Board>({
  connection: socket.createConnection("board-1"),
  validate,
})
reader.getStatus().readOnly // true
update(() => {
  draft(reader).tags.push("x")
}) // throws "readOnly"
```

There is one permission, not two: a client that may edit may also commit. Its transactions are
checked by every other client, but its commits are not checked by anybody (the server cannot
read a snapshot), so **a client that may edit is a client you trust**.

The connection also validates the shape of what it is handed (it fails with `"invalidValue"`),
so the server can pass along what came from the network without checking it by hand.

### Serving connections over a WebSocket

```ts
import { StateSyncLogError, StateSyncLogStore } from "state-sync-log"
import { StateSyncLogWebSocketServer } from "state-sync-log/websocket"
import { type WebSocket, WebSocketServer } from "ws"

const store = new StateSyncLogStore()

const server = new WebSocketServer({ port: 8080 }).on("connection", (socket, request) => {
  const user = userOf(request) // yours: a cookie, a token in the URL...
  socket.on("pong", () => unanswered.delete(socket))

  new StateSyncLogWebSocketServer({
    socket,
    store,
    access: (docId) => {
      // asked once per document this socket asks for
      if (!user || !canRead(user, docId)) {
        throw new StateSyncLogError("unauthorized")
      }
      return { readOnly: !canEdit(user, docId) }
    },
  })
})

// closes the sockets of the clients that are gone
const unanswered = new WeakSet<WebSocket>()
setInterval(() => {
  for (const socket of server.clients) {
    if (unanswered.has(socket)) {
      socket.terminate()
    } else {
      unanswered.add(socket)
      socket.ping()
    }
  }
}, 30_000)
```

The pings are for a client that dies without closing its socket, such as a laptop that loses its
network: without them the server keeps that socket, and its subscriptions, until TCP gives up,
which may take hours. Browsers answer them by themselves. Other WebSocket servers have an option
for it, such as `idleTimeout` in uWebSockets.js.

The server takes the connection from `store`, with the rights `access` gives:
`store.doc(docId).createConnection({ readOnly })`. Without `access`, anyone may read and edit
every document.

What `access` throws reaches that document on the client, and only that document:

| Thrown | On the client |
| --- | --- |
| `new StateSyncLogError("unauthorized")` | `load` rejects with `"unauthorized"`. A document already loaded stops |
| `new StateSyncLogError("notFound")` | `load` rejects with `"notFound"` |
| Anything else | The call fails as `"unavailable"`, and the client retries |

A refusal is not kept: the next call for the document asks `access` again, so rights given
after it are seen then.

A document that does not exist needs no refusal: the store says so, with its generation, so a
client that had the document tells a deletion from a restored backup that is older than it.

`access` is asked once per document and socket, not once per id. Before asking it, the server
reads in `store` which document is under the id (or that there is none), and serves what it
decides for that document only. Whenever another document is under the id (deleted and created
again, restored on its own, or created where there was none), the next call for the id asks
`access` again, and nothing of the new document goes through what was decided for the old one
(no read, no write, no push).

What `access` allows is kept for as long as the socket uses that document: while it is
subscribed to it (a loaded document is, from before its first call), has sessions of its
ephemeral state joined, or has calls for it in course. A socket that only makes calls for a
document, with none of those, has `access` asked again at its next call. When the rights of a
user change, [say so](#when-the-rights-of-a-user-change).

`access` may be `async` (to look the user's rights up in a database). One socket carries all
the documents of a client. More in [The WebSocket transport](./08-websocket.md).

### When the rights of a user change

#### `server.recheckAccess(docId?: string): void`

Asks `access` again for a document that socket has open, or for all of them without `docId`.
`server` is the `StateSyncLogWebSocketServer` of the socket. Keep the ones of each user, and call
it once the new rights are saved:

```ts
const serversOf = new Map<string, Set<StateSyncLogWebSocketServer>>() // by user id

webSocketServer.on("connection", (socket, request) => {
  const user = userOf(request)
  if (!user) {
    refuseWebSocket(socket, "log in again")
    return
  }
  const server = new StateSyncLogWebSocketServer({
    socket,
    store,
    access: async (docId) => {
      const role = await roleOf(user.id, docId)
      if (role === undefined) {
        throw new StateSyncLogError("unauthorized")
      }
      return { readOnly: role !== "editor" }
    },
  })
  const servers = serversOf.get(user.id) ?? new Set()
  serversOf.set(user.id, servers.add(server))
  socket.on("close", () => {
    servers.delete(server)
    if (servers.size === 0) {
      serversOf.delete(user.id)
    }
  })
})

// no role: the user is taken out of the document
async function changeRole(userId: string, docId: string, role: Role | undefined) {
  await saveRole(userId, docId, role)
  for (const server of serversOf.get(userId) ?? []) {
    server.recheckAccess(docId)
  }
}
```

| `access` now | On the client |
| --- | --- |
| Allows writing | `getStatus().readOnly` becomes `false`, and it can edit |
| Says `readOnly: true` | `readOnly` becomes `true`. Its edits the log does not have yet are discarded, after `beforeDiscardLocalChanges` |
| Throws `"unauthorized"` | That document stops, and what it shows to the others (its cursor) goes at once. Its other documents go on |
| Throws `"notFound"` | The same, but the document stops as if it had been deleted |
| Takes long, or throws `"unavailable"` or something that is not a `StateSyncLogError` | Nothing of the document is sent or accepted until `access` answers, and the others go on seeing its cursor as it was. The client retries |

A write that had already reached the store when `recheckAccess` was called finishes. With several
processes, call it in each one that has sockets of that user.

### Several processes

A process tells only its own connections of what happens to a document: the edits pushed and
the [ephemeral state](./13-ephemeral-state.md). So all the clients of a document have to reach
the same process. Since one socket carries all the documents of a client, splitting the
documents between processes takes one socket per group of documents, each to the process of
its group.

### Creating and deleting documents from a client

There is no client call for it, on purpose: who may create or delete documents is a decision of
the application. Expose it however the rest of your API is exposed:

```ts
app.post("/boards", async (request, response) => {
  const user = userOf(request)
  if (!user) {
    return response.status(401).end()
  }

  const storeDoc = await store.createDoc({ initialState: emptyBoard })
  await db.saveOwner(storeDoc.docId, user.id) // yours: the store does not know about owners
  response.json({ docId: storeDoc.docId })
})

app.delete("/boards/:docId", async (request, response) => {
  if (!(await isOwner(userOf(request), request.params.docId))) {
    return response.status(403).end()
  }
  await store.doc(request.params.docId).delete()
  response.end()
})
```

## Reading a document on the server

### `storeDoc.readCommittedState<State>(): Promise<StateSyncLogCommittedState<State>>`

The state as of the last commit, assembled from the snapshot. No rules and no client are
involved, so the server can export, index or back up documents without the application code.

```ts
const committed = await store.doc("board-1").readCommittedState<Board>()

committed.state // the Board at the last commit
committed.uncommittedEntries // entries of the log after that commit: 0 if `state` is the latest
```

> [!WARNING]
> **`state` is the document at its last commit, not the document now.** When
> `uncommittedEntries` is not 0, edits that the users already see are missing from it. An
> export, a backup or an index built from it is behind by those edits. For the document as it
> is now, see [The latest state, on the server](#the-latest-state-on-the-server).

```ts
type StateSyncLogCommittedState<State> = {
  state: State
  version: number // of the code that committed it: the shape `state` is in
  uncommittedEntries: number // the same number as `doc.getStatus().uncommittedEntries`
  lastIndex: number // the last entry of the log
  headVersion: number // changes with every commit
  requiredVersion: number // the version of the code a client needs. Above `version` while the document is being upgraded
  generation: string // of the store: another one after a backup was restored
  incarnation: string // of the document: another one after it was created again under its id, or restored on its own
}
```

`version` is the one of [Versions and migrations](./09-versions.md). The server runs no
migration: after a release that changes the shape of the state, a document shows up here in the
old shape until a client on the new code that may write has opened it, which is a moment:
that client commits as soon as it has read the document. Code that reads
states on the server looks at `version` to know which shape it has in its hands.

`lastIndex` and `headVersion` are for telling whether there is something new since the last
time, without reading the state: `lastIndex` grows with every entry written, and `headVersion`
changes with every commit.

```ts
update(() => {
  draft(doc).tags.push("a")
})
await doc.whenSynced()

const before = await storeDoc.readCommittedState<Board>()
before.state.tags // []: not committed yet
before.uncommittedEntries // 1

await doc.commit()

const after = await storeDoc.readCommittedState<Board>()
after.state.tags // ["a"]
after.uncommittedEntries // 0
```

The type parameter is a cast, at the one place where the server looks inside a document: the
store does not check it. Without it the state is a `StateSyncLogJSONObject`.

The transactions after the last commit cannot be applied by the server: that needs the rules.
In practice clients commit 2 minutes after the last edit, sooner while many are made, and when
the application asks. If the last one leaves before that, the state here stays as it was until
somebody who may write has the document open for that long. Where that matters, commit
[as the user leaves](./06-offline-and-commits.md#committing-when-the-user-leaves).

#### The latest state, on the server

For the state with what is not committed yet, the entries after the commit have to be applied
and validated, and that is what a document does. A server that has the rules loads one, as
any client would:

```ts
import { validate } from "./board" // the same rules the clients run

try {
  const doc = await StateSyncLogDoc.load<Board>({
    connection: store.doc("board-1").createConnection({ readOnly: true }),
    validate, // the ones the clients ship
  })
  const latest = doc.getState()
  doc.dispose()
} catch (error) {
  if (isStateSyncLogError(error, "versionRequired")) {
    // the clients run newer rules than this server: it has to be deployed again
  } else {
    throw error
  }
}
```

This makes the server one more client of the rules: when they change, it is deployed with the
new ones and the new schema, as the clients are ([Versions and migrations](./09-versions.md)). With a
read-only connection it stops nobody, and it does not upgrade a document: one that no client
on the new code has opened to write yet is loaded and shown migrated, in memory only. With a
connection that may
write it is the one that upgrades the document, and stops the clients on older code. A
server left behind does not give a wrong state: once a client on a newer version has opened the
document, its own stops with `"versionRequired"`. A server that only uses `readCommittedState`
has no rules, and nothing to deploy when they change.

Ways to keep the rules out of the server that holds the store:

| Option | How | What it costs |
| --- | --- | --- |
| A reader service | Another process, deployed with the clients, that connects to the store as they do (over the WebSocket) and loads documents | One more service; it is the only one to deploy when the rules change |
| Rules loaded at run time | The server imports the bundle of rules the clients were built with (`await import(url)`). If the document asks for a newer version, it stops with `{ reason: "versionRequired", requiredVersion }` (or `load` rejects with `"versionRequired"` and `error.requiredVersion`), and the server loads again with that bundle | The server runs code it downloads: it has to trust where it comes from |
| No rules at all | `readCommittedState`, after asking a connected client to `commit`, or accepting the state of the last commit | Nothing |

### `storeDoc.readSnapshot(): Promise<Uint8Array>` and `StateSyncLogDoc.readState<State>(options): State`

The state of the document **now**, with what is not committed yet, for code that does not want
to open a document: an endpoint that returns it, an export, a search index, a page that only
shows it. The work is split in two, so that the server still knows nothing of the data:

- `readSnapshot` runs on the server. It returns bytes: the last commit and the log after it.
  If commits keep replacing the head while it reads, it gives up after 4 reads and throws
  `"unavailable"`: call it again.
- `readState` runs wherever the code of the application is, another service or a browser. It
  takes those bytes and your schema (`version`, `migrations`, `validate` or `applyTx`), and returns the state, migrated and decided with
  your rules.

```ts
// the server: an HTTP endpoint, no WebSocket
app.get("/docs/:docId/snapshot", async (request, response) => {
  response.type("application/octet-stream")
  response.send(await store.doc(request.params.docId).readSnapshot())
})

// a service, or a client
const response = await fetch(`/docs/${docId}/snapshot`)
const board = StateSyncLogDoc.readState<Board>({
  snapshot: new Uint8Array(await response.arrayBuffer()),
  ...boardSchema, // the same schema the clients use (Versions and migrations)
})
```

| | `readCommittedState` | `readSnapshot` + `readState` |
| --- | --- | --- |
| Needs your schema | No | Yes, where `readState` runs |
| The state | Of the last commit, in the shape it was committed in | Up to the last entry of the log, migrated and decided with your rules |
| Cost | Reads the head | Reads the head and the log after it; `readState` replays that log, as a client that loads |

`readState` gives what `load` followed by `getSyncedState` would, with one difference: nobody is
told the version of the code that runs it. Run by code that is newer than the clients, it
**does not stop them**, and it does not wait for the document to be upgraded
([Versions and migrations](./09-versions.md)). While they are still on
the older version, what it returns is the state as the new code will decide it, which can
differ from what they show in the edits that are not committed yet. It is synchronous: the
bytes hold all it needs. It throws `"versionRequired"` if the document requires newer code than
the one that calls it, `"invalidValue"` if the bytes are not a snapshot, and whatever a
migration throws.

Each call replays the log from the last commit. For an endpoint that is called often, keep the
result by `generation`, `incarnation`, `lastIndex`, `headVersion` and `requiredVersion` of
`readCommittedState()`: while the five are the same, so is the result. `requiredVersion` is part
of the key because a client on newer code raises it before it writes anything, and from then on
older code is refused. `generation` and `incarnation` are part of it because after
[restoring a backup](#restoring-a-backup), or deleting the document and creating another one
under its id, the other numbers can come again with other edits behind them.

## The version a document requires

The store keeps, for each document, the newest version a client that may write has connected
with, and takes writes only from clients on that version
([Versions and migrations](./09-versions.md)). It needs no configuration: clients raise it by
connecting. While it is above the version of the last commit (`readCommittedState().version`)
the document is being upgraded: the store takes no edit, and the only commit it takes is the
one of the new code that covers the whole log.

### `storeDoc.setRequiredVersion(version: number): Promise<void>`

Sets it by hand, lower included, down to the version of the last commit: below that it
rejects with `"invalidValue"`. For taking back a version that was required by mistake, before
a client has upgraded the document
([Taking a version back](./09-versions.md#taking-a-version-back)).

```ts
await store.doc("board-1").setRequiredVersion(1)
```

Connected clients are told: those on older code than the new value stop. Clients that had
already stopped stay stopped until they load the document again.

## Restoring a backup

A backup is a copy of what the storage holds (the SQLite file, for instance). Restoring it
takes the documents back to that moment. The clients have to be told, and that is the one
thing to do by hand:

1. Stop every server over that storage.
2. Put the backup in place.
3. Call `resetGeneration()` once, then start the servers.

```ts
const store = new StateSyncLogStore({ storage })
await store.resetGeneration()
```

### `store.resetGeneration(): Promise<void>`

A store has a **generation**: a random id, made the first time a store is opened over a storage
and kept in it, so every server over the same data reports the same one. A client learns it
when it connects. `resetGeneration` replaces it with a new one. A document is of one history
from its load to its end: one that then connects and finds another id than the one it knew
**stops**, with `getStatus().stopped?.reason === "historyReplaced"`, and the application loads it again
to go on from what the store has.

```
backup taken with [x1, x2]. Alice adds x3 (accepted), then x4 while the servers are down.
The backup is restored and the generation reset.

Alice reconnects   -> her document stops, still showing [x1, x2, x3, x4].
                      x4 is handed to beforeDiscardLocalChanges
Alice loads again  -> [x1, x2]
Bob reconnects     -> his document stops; loaded again, [x1, x2]
```

```ts
doc.subscribeStatus((status) => {
  if (status.stopped?.reason === "historyReplaced") {
    doc.dispose()
    openDocument() // whatever calls StateSyncLogDoc.load in the application
  }
})
```

**The document loaded again may stop once more**, with `"historyReplaced"` too: load again each
time, as the listener above does when `openDocument` subscribes it to the new document. It
happens when the load reads the local copy before the old data is deleted from it (the document
that stopped was in the middle of a write, or another tab that was offline put it back). Nothing
is lost by it; `beforeDiscardLocalChanges` may be given the same edits again, with the same
`id`s. Waiting for `await doc.whenPersisted()` before loading saves that extra round in the
first case, if the deletion works (a failed one is told to `subscribeFault`, not by what
`whenPersisted()` resolves with), and is optional.

| On each client | |
| --- | --- |
| What the server had accepted after the backup | Gone, for everybody |
| Edits that had not been sent yet, or whose answer never came | **Not sent.** They go to `beforeDiscardLocalChanges` with the reason `"historyReplaced"` and what the user was seeing. `tx.whenDecided()` resolves with `reason: "discarded"`. One that was sent before the backup was taken may be in it: look at the document loaded again before making an edit again |
| The document | Stops, with `stopped: { reason: "historyReplaced" }`, on every client that was on the old data, whether it lost anything or not. It goes on showing what the user was seeing. `update` and `emit` throw `"stopped"` |
| The local copy (`persistence`) | What it had of the old data is deleted, so the next load is from the server. Edits other sessions left unsent there are handed over too |
| What the hook is given to work with | The edits and the old view. They are applied again, the ones that still make sense, on the document that is loaded next |

Why the unsent edits are not sent by themselves: they were made on a document that no longer
exists. Alice's x4 may be "mark x3 as done". The application knows what its operations mean and
can show them, keep them, or apply again the ones that still make sense.

- **Anything that takes the stored data of the store back needs it**: the whole storage, or
  the blobs alone. The generation is of the whole store, so every document of every client
  stops and is loaded again, including the ones that did not change. For one document alone,
  see [Restoring one document](#restoring-one-document).
- **Nothing else changes the generation**: restarting, deploying new code, adding or removing
  servers leave it as it is.
- **A restore without `resetGeneration` is not supported.** Some clients find out by
  themselves, and that is a best effort, not a guarantee: one that had read further than the
  restored data gets to stops with `"historyReplaced"` at its next read. One that had not
  read past the backup notices nothing. And one that had, but connects after others have
  written past where it was, notices nothing either: it goes on with a state the server
  never had, and may save it as the document. Call `resetGeneration`: it is what stops every
  client and hands over every edit.
- **Stop the servers to restore.** A client compares generations when it connects, so that
  is when it stops. A connection that lives through a restore all the same does no
  harm: every write says the generation it is for, the store refuses the ones made for
  another, and a store whose generation is reset while it runs tells its clients to read.
  What they had not sent is handed to the discard hook, as after any restore.
- To take one document back without touching the others, either restore its records
  ([below](#restoring-one-document)), or do it forwards: edit it, with
  [`replace`](./03-editing.md#replacedraft-t-target-t-void) and the state to go back to. That is
  one more edit, which every client applies as any other, and nobody stops.

### Restoring one document

A storage of your own can put back the records of one document from a backup (its head, its
log, what it remembers of its writers, and its blobs) while the store runs. Then call
`resetIncarnation()` on it, once, with nothing written to the document and nothing read of it in
between: restore and call it in one transaction of your storage, so that the restored records
and the new incarnation become visible together, or keep the document from being written and
read (closing its connections, for instance) until the call returns.

```ts
await restoreRecordsOf("board-1") // yours: your storage, your backup
await store.doc("board-1").resetIncarnation()
```

`storeDoc.resetIncarnation(): Promise<void>` gives the document an **incarnation** it never
had. Its clients find another one than the
one they knew at their next read, which the call asks them for, and **stop** with
`"historyReplaced"`, as after a restore of the whole store: the table above holds for them.
The clients of the other documents go on, and the generation of the store stays. What clients
were uploading for the incarnation the document had, and no commit keeps, is deleted, and
writes made for it are refused. Rejects with `"notFound"` if the document does not exist.

## Deleting

### `storeDoc.delete(): Promise<void>`

Deletes the head, the log and the blobs, and tells the connected clients.

```ts
await storeDoc.delete()

// on each connected client
doc.getStatus().stopped // { reason: "documentDeleted" }
doc.emit(ops) // throws "stopped"
```

A client with pending edits gets `beforeDiscardLocalChanges` with `reason: "documentDeleted"`
first.

The id can be given to a new document afterwards ([`createDoc`](#storecreatedocstateoptions-promisestatesynclogstoredoc)).
The clients of the deleted one tell the difference: a client that was offline and opens the id
again from its local copy stops with `"historyReplaced"` if there is a new document under it,
and with `"documentDeleted"` if there is none.

## Storages

| Storage | Entry | For |
| --- | --- | --- |
| `StateSyncLogMemoryStoreStorage` | `state-sync-log` | Tests, demos. The default |
| `StateSyncLogSqliteStoreStorage({ path })` or `({ database })` | `state-sync-log/sqlite` | A server with one process. Uses `node:sqlite` |
| Your own | | [Your own transport and storage](./11-custom-transport-and-storage.md#store-storage) |

The provided storages serve one process. Several server processes over one database need the
pushes, and the ephemeral state, shared between them, which is not included
([Several processes](#several-processes)).

## Fixed limits

The store and the server side of a channel also refuse what no client of this library sends, so
that a client written to do harm cannot make the server hold or do an unbounded amount of work.
They are not options. The limits of an answer only cut it short, and a large document or a long log
reaches them:

| Limit | Value | When it is passed |
| --- | --- | --- |
| Entries in one `append` | 1000 | `"tooLarge"` |
| Entries in the answer to one `sync` | 1000, and 4 MiB (one entry at least) | The answer stops there; the client asks for the rest |
| Keys of chunks in the answer to one `sync` | 4096, and 256 KiB with the entries | The answer stops there; the client finds the rest from the root |
| Blobs in the answer to one `getBlobs` | 256, and 256 KiB (one blob at least) | The answer stops there; the client asks for the rest |
| Length of the key of a blob | 256 characters | `"invalidValue"` |
| Size of one blob | 8 MiB, or 2 × `maxEntryBytes` if that is more | `"tooLarge"` |
| Documents in use at a time over one channel (one socket of one client): subscribed to, or with a call being answered | 1000 | `"unavailable"` for the next one, until the client is done with another: for its calls, and for its subscription, which the client is told is refused (a `load` with no local copy rejects, with a `message` that says why; a document that is loaded, or that has a local copy to load from, is not live and tries again as it does after a disconnection) |
| Length of a `docId` over a channel | 1024 characters | `"tooLarge"` |
| Calls of one channel being answered at a time | 1000 | `"unavailable"`: the client retries |
| Answers of one channel not yet sent | 64 MiB, or 64 × `maxUnsentBytes` if that is more | `"unavailable"`: the client retries |
| One message of a client, however many pieces it comes in | 128 MiB | The message is dropped |
| Sessions joined to the [ephemeral state](./13-ephemeral-state.md) over one channel | 1000 | The next join is ignored |
| Length of a session id or a key of the ephemeral state | 256 characters | Ignored |

A document whose `commit` is refused with `"tooLarge"` or `"invalidValue"`, or its `append`
with `"invalidValue"`, stops with `stopped.reason` `"refused"`: sending the same again would be
refused again. An `append` refused with `"tooLarge"` because one of its entries is over the
limit of the server ([`maxEntryBytes`](#new-statesynclogstoreoptions), which the refusal says)
makes the client read, and hand over what is over it; it stops at a refusal that says no limit,
or one that every entry of the call fits in.
