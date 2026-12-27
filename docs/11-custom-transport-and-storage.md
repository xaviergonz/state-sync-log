# 11. Your own transport and storage

[Index](./README.md) · Previous: [Errors](./10-errors.md) · Next: [Undo and redo](./12-undo.md)

## Overview

Most applications need none of this: the library comes with a
[WebSocket transport](./08-websocket.md), and with storages for the server and the client. This
page is for replacing one of them. All of these pieces carry or store bytes, and understand
nothing of what is in them:

| To | Implement | Side | Provided |
| --- | --- | --- | --- |
| Use a channel that is not a WebSocket: a `MessagePort`, WebRTC, a TCP socket | [`StateSyncLogMessageChannel`](#any-other-channel): `send` and `onMessage` | Both | WebSocket |
| Use a request/response transport (HTTP + SSE), or wrap another connection | [`StateSyncLogConnection`](#the-connection-contract): its eight functions | Between | `storeDoc.createConnection()`, and the ones of the WebSocket and protocol clients |
| Keep the documents of the server in another database: the log, the writers, the head and the blobs | [`StateSyncLogStoreStorage`](#store-storage) | Server | Memory, SQLite |
| Keep the local copy of a device, and its outbox, somewhere else | [`StateSyncLogLocalPersistence`](#local-persistence) | Client | IndexedDB, SQLite |

The layers of the transport, each one built on the one below:

```
StateSyncLogWebSocketClient / StateSyncLogWebSocketServer   a WebSocket, with reconnection
StateSyncLogProtocolClient / StateSyncLogProtocolServer     any channel of binary messages
StateSyncLogConnection                                      the contract
```

With a transport of your own, reconnecting it is its job, and closing it is up to whoever opened
it. Retrying calls, catching up and sending the outbox again is always the document's.

The logic of the storages stays in the library on both sides: the store decides order, times and
expiry, and the document decides what to write and when. An adapter only has to be atomic.

## Any other channel

The WebSocket transport is two things: the socket, and the protocol spoken over it (calls,
answers and pushes as binary messages). `state-sync-log/protocol` is that protocol by itself,
for a transport of your own: anything that carries binary messages both ways, and knows
nothing of what is in them.

### `StateSyncLogMessageChannel`

```ts
interface StateSyncLogMessageChannel {
  send(message: Uint8Array): void // may throw or drop the message if the link is down
  onMessage(listener: (message: Uint8Array) => void): () => void
  // optional (e.g. a getter over `bufferedAmount`): lets the server cap slow clients. Its side
  // needs it if the channel can be slower than the pushes
  readonly unsentBytes?: number
}
```

### `new StateSyncLogProtocolClient(options)` and `new StateSyncLogProtocolServer(options)`

The two ends. This example puts the store in one thread and a document in another, joined by a
`MessageChannel`. A `SharedWorker` port looks the same. A WebRTC data channel has to be an ordered
one, with `"arraybuffer"` as its `binaryType`: the listener is given `new Uint8Array(event.data)`, and
`unsentBytes` is a getter over its `bufferedAmount`.

```ts
import {
  StateSyncLogProtocolClient,
  StateSyncLogProtocolServer,
  type StateSyncLogMessageChannel,
} from "state-sync-log/protocol"

const channelOf = (port: MessagePort): StateSyncLogMessageChannel => ({
  send: (message) => port.postMessage(message),
  onMessage(listener) {
    const handler = (event: MessageEvent) => listener(event.data)
    port.addEventListener("message", handler)
    port.start()
    return () => port.removeEventListener("message", handler)
  },
})

const { port1, port2 } = new MessageChannel()

// the side that has the store
const channelServer = new StateSyncLogProtocolServer({
  channel: channelOf(port1),
  store,
  access: (docId) => {
    if (docId === "secret") {
      throw new StateSyncLogError("unauthorized")
    }
    return {}
  },
})

// the side that has the documents
const client = new StateSyncLogProtocolClient({ channel: channelOf(port2) })
const doc = await StateSyncLogDoc.load<Board>({
  connection: client.createConnection("board-1"),
  validate,
})

await StateSyncLogDoc.load({ connection: client.createConnection("secret") }) // rejects with "unauthorized"
await StateSyncLogDoc.load({ connection: client.createConnection("missing") }) // rejects with "notFound"
```

The client does not know when your channel goes down or comes back. Tell it:

```ts
client.notifyClose() // calls in flight fail; documents go "offline"
doc.getStatus().connection // "offline"

client.notifyOpen() // documents catch up by themselves
```

When the rights of the client change, `channelServer.recheckAccess(docId?)` asks `access` again
([The server](./07-server.md#when-the-rights-of-a-user-change)).

When you are done with them, `client.dispose()` and `channelServer.dispose()` let go of the
channel for good: calls in flight fail, and nothing more is sent or heard. Neither closes the
channel: closing it is up to whoever opened it.

```ts
new StateSyncLogProtocolClient({
  channel,
  initialState: "connecting", // "open" by default. While connecting, calls wait for notifyOpen
  callTimeoutMs: 30_000, // default
  // 0 turns the heartbeat off
  heartbeatMs: 20_000, // default
  onUnresponsive: () => {
    client.notifyClose()
    reopenMyChannel() // yours; it ends in client.notifyOpen()
  },
})
```

`callTimeoutMs` is how long a call to the server (reading, appending, committing...) waits for
its answer. After that it fails as `"unavailable"`, and the document retries it as after any
disconnection. It is there for the channel that stays up and loses a message: without it the
document would wait for that answer for ever. A call made while the channel is `"connecting"` has its
whole time again when `notifyOpen` sends it.

A slow channel is not a reason to fail. Long messages go in pieces of `maxMessageBytes` (16 KB), and
every message or piece that arrives starts the time again, so an answer may take minutes. The server
end does the same for a long message of the client: once per second at most, it says that it is
arriving, so keep `heartbeatMs` and `callTimeoutMs` well above a second. What a channel needs is to
carry a piece within the shorter of the two: some 1 KB/s with the defaults.

A call whose answer was lost still fails: it gets no more time once the server has had it for
`callTimeoutMs` with no answer, which the client learns from its pings (only the answer to a call
made less than `callTimeoutMs` after it still gives it some). The answers to the pings give it time too,
so with the defaults it fails in 70 to 90 seconds, and later if the round trip takes seconds or
`heartbeatMs` is longer. This asks three things of your channel:

- **It keeps the order of the messages**, in each direction.
- **It has `unsentBytes` on the side of the server** if it can be slower than the pushes. Without it
  the server cannot hold them back, the answers to the pings wait behind more and more of them, and
  such a call may never fail.
- **It carries messages both ways, or is closed.** With the pushes arriving and every ping lost, such
  a call never fails either.

`onUnresponsive` is for the channel that dies without telling anybody. With it, the client
sends a ping when nothing has come from the server for `heartbeatMs`, and calls it when
nothing comes for as long again. It has to call `notifyClose`: while the channel counts as open, it
may be called again. The server end answers the pings by itself. A channel that
cannot die in silence (a `MessagePort`, a `SharedWorker`) does not need it.

While a document listens or a call waits, the client pings at every beat, with or without
`onUnresponsive`. The answer says how many pushes the server end has sent, and a client that has counted
another number sends a `"behind"` to every document. That is what finds a push lost on a
channel that stays up. `heartbeatMs: 0` turns all of this off, and then only the answer to another
call gives more time to the ones that wait.

### A subscription the server has no room for

A channel takes [1000 documents in use at a time](./07-server.md#fixed-limits). The client
asks for the pushes of a document when its first listener subscribes, and each time it asks
it says which attempt it is (a number). A server end that has no room for it answers that
attempt with a refusal, with the code `"unavailable"` (`"tooLarge"` for an id over the limit of
its length) and a message that says why; one that takes it answers nothing. The client end
then:

- fails the `sync` calls of that document that are waiting for their answer with that code and
  message: a `load` in course rejects with it, unless there is a local copy to load;
- gives a `"disconnected"` push to the listeners of the document: a document that was loaded
  stops being live, and reads again after a while, as after any disconnection;
- asks again with the next `sync` of that document (the retry of a document that was loaded,
  or a new `load`), and after a reconnection, when it asks for every document that listens.

So a document is never shown as live while its pushes are not coming. A refusal of an attempt
that is not the last one the client made for that document (it unsubscribed and subscribed
again before the refusal came) is ignored. The refusal is not a push: it is not counted with
them, and a client that lags gets it at once.

## The connection contract

Advanced: most applications use [the WebSocket classes](./08-websocket.md) and never see this.

### `StateSyncLogConnection`

```ts
interface StateSyncLogConnection {
  readonly docId: string

  // the one call a document catches up with: it tells the version of the code that makes it,
  // whether it means to write and where the document is, and gets the generation of the store,
  // the incarnation of the document and what the document is missing (the head, if it is
  // another one, and a run of entries)
  sync(args: StateSyncLogSyncArgs): Promise<StateSyncLogSyncResult>
  // the transactions of one session, in order. The answer says what the log has of that
  // session: the three kinds are answers, not failures. The entries that were appended are
  // pushed, to the listeners of this connection too
  append(args: StateSyncLogAppendArgs): Promise<StateSyncLogAppendResult>
  // replaces the head, if `expectedHeadVersion` is the one there is. With `ok: false` nothing
  // changed, and `head` is the current one
  commit(args: StateSyncLogCommitArgs): Promise<StateSyncLogCommitResult>
  // all of them or none: 256 blobs and 256 KiB at most, unless it is a single blob. Safe to
  // repeat: a blob that is there is kept. Refused, as a write, for another history
  putBlobs(args: StateSyncLogPutBlobsArgs): Promise<void>
  // renews how long the store keeps the blobs under `keys` that no head keeps, as a putBlobs of
  // them would, without their bytes. `missing` are the keys that have no blob, `keptForMs` how
  // long the others are kept from now. 1000 keys at most (MAX_TOUCH_KEYS). Refused, as a
  // write, for another history
  touchBlobs(args: StateSyncLogTouchBlobsArgs): Promise<{ missing: StateSyncLogBlobKey[]; keptForMs: number }>
  // one result for each key, in their order, null for a blob that is not there. The answer may
  // have the first ones only (one at least): the caller asks again for the rest
  getBlobs(keys: StateSyncLogBlobKey[]): Promise<(Uint8Array | null)[]>

  // does not throw because the server cannot be reached: the `sync` that comes next says so
  subscribe(listener: (push: StateSyncLogPush) => void): () => void

  // joins the ephemeral state of the document as `sessionId`, until `leave`, also across
  // reconnections. See "The ephemeral state" below
  joinEphemeral(
    sessionId: string,
    listener: (push: StateSyncLogEphemeralPush) => void
  ): StateSyncLogEphemeralMembership
}

// the pushes of what was written say the incarnation it was written to: a client on another one
// reads instead of taking them
type StateSyncLogPush =
  | { kind: "entries"; entries: StateSyncLogEntry[]; headVersion: number; incarnation: string }
  | { kind: "head"; headVersion: number; incarnation: string }
  // pushes may have been lost: catch up. The protocol server also sends it when the document
  // under the id is another one, and forwards its pushes after the subscriber's next call for
  // the id (the `sync` a document makes for a "behind")
  | { kind: "behind" }
  | { kind: "disconnected" } // pushes have stopped; they come back with a "behind"
  // the document was deleted: the incarnation it had. A document on another one (it reads the
  // document created again under that id) only reads. Pushes of a document created later under
  // the id come only after the next call for the id, or a new subscription
  | { kind: "deleted"; incarnation: string }
  // the document requires this version from now on
  | { kind: "versionRequired"; requiredVersion: number; incarnation: string }

// the history of the document a client is on: the generation of the store (another one after
// a backup of the store was restored) and the incarnation of the document (another one after
// it was deleted and created again under its id, or restored on its own). Both are the ones the
// last `sync` answered
type StateSyncLogHistory = { generation: string; incarnation: string }

type StateSyncLogPutBlobsArgs = StateSyncLogHistory & {
  blobs: { key: StateSyncLogBlobKey; bytes: Uint8Array }[]
}
type StateSyncLogTouchBlobsArgs = StateSyncLogHistory & { keys: StateSyncLogBlobKey[] }
// an append and a commit say the version of the code that makes them, and the history they
// are for
type StateSyncLogAppendArgs = StateSyncLogHistory & {
  version: number
  client: string // the session whose transactions these are
  firstSeq: number // the number of the first one; the rest follow it
  baseIndex: number // the last entry its author had read when it wrote the first one
  entries: Uint8Array[]
}

// an entry of the log: who wrote it and which of their transactions it is, next to the bytes
type StateSyncLogEntry = {
  index: number
  client: string
  seq: number
  bytes: Uint8Array
}

// what the store remembers of a session: every transaction of it up to `seq` is in the
// log, at `index` or before
type StateSyncLogReceipt = { seq: number; index: number }

// what the log has of the session once the call is done, as a `sync` would say it. The
// transactions it did not have were appended, in order, and the ones it had are skipped; it
// appends none when one before `firstSeq` is missing (the receipt is behind the call), nor when
// it knows nothing of the session and has forgotten one that wrote after `baseIndex` (no receipt)
type StateSyncLogAppendResult = {
  receipt: StateSyncLogReceipt | null // null: the store knows nothing of the session
  sweptIndex: number
  headVersion: number
}
type StateSyncLogCommitArgs = StateSyncLogHistory & {
  version: number
  expectedHeadVersion: number
  root: StateSyncLogBlobKey // the chunk the state of the new head hangs from
  through: number // the new head covers the log up to this index
  keep: StateSyncLogBlobKey[] // blobs the new head uses
  drop: StateSyncLogBlobKey[] // blobs only the previous head used
}
type StateSyncLogCommitResult = { ok: boolean; head: StateSyncLogHeadInfo }

type StateSyncLogHead = {
  headVersion: number // which head of the document it is: one more with each commit
  root: StateSyncLogBlobKey // the chunk its state hangs from
  codecId: string // how its chunks are encoded: the one the document was created with
  version: number // the version of the code that committed it, and of every entry after it
  through: number // it covers the log up to this index
}
type StateSyncLogHeadInfo = StateSyncLogHead & {
  lastIndex: number
  // the version of the code a client needs. While it is above `version` the document is being
  // upgraded: nothing is appended, and the only commit taken is one through `lastIndex`
  requiredVersion: number
}

type StateSyncLogSyncArgs = {
  version: number // of the code of the client
  // the client means to write: only then does its version become the one the document requires
  write: boolean
  // "head": the client knows no history of the document. Otherwise where it is on its
  // history: headVersion 0 and after 0 ask from the head of it (nothing held, or loading it again)
  at: "head" | (StateSyncLogHistory & { headVersion: number; after: number })
  limit: number // entries it takes at most: 1 or more
  clients: string[] // the sessions it has transactions to send of: 1000 at most
  // if given, the incarnation of the document the sync is for (null: none). Checked in the same
  // step as the rest, before anything is raised: "historyMismatch" if another one is under the
  // id. A document does not give it; the protocol server does, for the document it opened
  expected?: string | null
}

type StateSyncLogSyncResult =
  // the document requires newer code: nothing of it was read
  | ({ kind: "versionRequired"; requiredVersion: number } & StateSyncLogHistory)
  // the store has no such document. The generation tells a client that had it whether it was
  // deleted or a backup from before it existed was restored. No incarnation: there is no
  // document to have one
  | { kind: "notFound"; generation: string }
  | {
      kind: "ok"
      generation: string
      incarnation: string // of the document: a client that was on another one starts from the head
      readOnly?: boolean // filled in by the connection, not by the storage
      maxEntryBytes?: number // missing: 1 MB
      maxEphemeralStateBytes?: number // missing: 8 KB
      maxEphemeralStateKeys?: number // missing: 64
      lastIndex: number // a client that has that entry is up to date
      // when it is not the one the client is based on
      head?: StateSyncLogHead
      // for a client that asked from "head": keys of the chunks of the head, so that it asks for
      // them at once and not level by level. A hint: any may be left out, or be of no use, but
      // `getBlobs` has to take them all
      headKeys?: StateSyncLogBlobKey[]
      // a gapless run from entriesAfter + 1
      entriesAfter: number
      entries: StateSyncLogEntry[]
      // what the store remembers of each session of `clients`, in their order: null for one
      // it knows nothing of
      receipts: (StateSyncLogReceipt | null)[]
      // the highest index a session the store has forgotten wrote at. 0 in a new document
      sweptIndex: number
    }
```

Implementing it for a store in another process means forwarding: each function sends a request,
and the server calls the same function on `storeDoc.createConnection(options)` and sends the answer
back. `access` decides at the server that holds the store: a relay in front of it forwards and
decides nothing, because a protocol server stamps its own binding on what it forwards, so two
protocol servers stacked where the front one decides are not supported. The rules of the contract:

- **Bytes are opaque.** Carry them as they are. A head is not bytes: it is the handful of
  fields above, which the store keeps and compares.
- **Failures are `StateSyncLogError`s.** `"unavailable"` means "try again later" and is the only one
  the document retries later. `"unauthorized"`, `"notFound"`, `"tooLarge"`, `"missingBlob"`,
  `"invalidValue"`, `"versionRequired"` and `"historyMismatch"` are answers, and three of them
  say what the document is missing:
  - `"historyMismatch"` says the history the store is on (`error.history`: its generation, and
    the incarnation of the document under the id, null for none), when it knows it. A document
    that is told another history than its own ends at once, as when a `sync` says it; one that
    is told none (a protocol server that refuses a write for another document than the one it
    asked `access` for) waits and reads again, as after `"unavailable"`.
  - `"tooLarge"` for an `append` with an entry larger than the store takes says the largest it
    takes (`error.maxEntryBytes`), the same limit its `sync`s say from then on. The document
    takes it and reads, and the transactions that do not fit are handed to the application. A
    refusal that says no limit (one for the number of entries of the call), or one by which
    every entry of the call fits, stops it. A connection whose refusals say a lower limit than
    its reads makes the document send the entry and read again in a loop, with no wait between
    the two: each read puts the limit back.
  - `"unauthorized"` for a write: from then on the `sync`s of that connection say `readOnly:
    true`. The document reads again at once, and the read says what it may do: a connection that
    refuses writes while its reads say it may write makes it write and read again in a loop,
    with no wait between the two.
- **The connection never retries a call.** The document does. Repeating an `append` whose answer
  was lost is safe: the store skips the transactions it already has, and answers with the same
  receipt.
- **Every call says what it needs, and nothing is remembered between calls.** `sync` says the
  version of the code that makes it and whether it means to write, and `append` and `commit`
  say that version and the history of the document they are for (the generation of the store
  and the incarnation of the document); `putBlobs` and `touchBlobs` say the history. The store
  takes a write only from the version the document requires: it refuses one of a lower version
  (`"versionRequired"`), one of a higher version (`"unavailable"`), and one for another history
  (`"historyMismatch"`, with the history it is on). So nothing sent for a document that was deleted lands in the one created again under
  its id.
- **A `sync` may say which document it is for.** `expected` is the incarnation of the document
  it is for, and the store checks it in the same step as the read. The protocol server fills it
  in with the document it read under the id before asking `access`, so that what `access`
  decided never reads another one (the blobs it reads, it checks against the document under the
  id once they are read: a document that is another one by then is a `"historyMismatch"`, and
  the document reads its head again). A connection that wraps another, in a `store` of your
  own, has to pass `expected` on: one that drops it still works, but its syncs are not bound,
  and may answer for whatever document is under the id when they run.
- **A document that is being upgraded takes no edit.** While it requires a newer version than
  the `version` of its head, `append` fails with `"unavailable"`, and `commit` answers
  `ok: false` unless it covers the whole log (`through` is `lastIndex`). That commit sets
  the `version` of the head to the version of its author. The `root` of a commit has to be a blob that is kept:
  one of `keep`, or one an earlier head kept (`"missingBlob"` otherwise). A transport has nothing to keep for a connection, and nothing to say again
  when it reconnects: it carries the arguments as they are.
- **A connection should not outlive its server in silence.** When the server behind it stops,
  the calls in flight fail and the document gets a `"disconnected"`, before the `"behind"` of
  whatever comes back. That push is how the document tells a call of a link that is gone from
  one of the link there is now: the failure of a call that was in flight when a
  `"disconnected"` came says nothing of the server, but one that fails after a `"behind"`
  alone is taken as that server's answer.
  The document calls `sync`
  again on what comes back, and that answer is how it learns that the store was
  restored from a backup ([The server](./07-server.md#restoring-a-backup)). One that does
  outlive it writes nothing into the history that replaced the one it knew: its writes are
  refused for their history.
- **Pushes are hints.** Losing one is fine as long as a `"behind"` follows at some point: the
  document repairs itself with `sync`. It never polls, so a connection that can lose a push
  without noticing has to send a `"behind"` by itself (when it reconnects, or from time to
  time): a document that only reads would otherwise stay on what it had. A link that can die
  in silence, or lose a message, needs a heartbeat for that, as the one of
  `StateSyncLogProtocolClient`, which also counts the pushes. The store does its part: a
  storage failure that may have written sends a `"behind"` to the listeners of the document.
- **Every listener is pushed everything that gets in the log.** The entries of an `append`
  and the head of a `commit` are pushed to every listener of the document, the ones of the
  connection that made the call too, in the order of the log. The answer of `append` only
  says where the entries are: a document that was not pushed them by then reads. So a
  transport has one rule (what the store pushes goes to every listener of that document) and
  nothing to work out from an answer: a call that fails, times out or is answered late leaves
  nothing to tell anybody.
- **The bytes of an edit do not travel back to whoever sent them.** That is the doing of
  the protocol of the channel, and a connection of your own may do the same or send the push
  whole. The protocol server sends the client that is appending, in the place of that push, only where the
  entries are; the protocol client makes the push with the bytes of the call, and gives it to
  its listeners as any other. The server knows the entries by their bytes being the same
  objects the call came with, which is what the store pushes: a connection wrapped so that it
  pushes copies of them has them sent whole.
- **An answer and a push may arrive in either order.** The document does not rely on one.
  `storeDoc.createConnection()` pushes before it answers and `StateSyncLogProtocolClient` gives
  both in the order they came, which saves the document a `sync` for each `append` whose
  answer would otherwise come first, and nothing else.
- **A push is not changed after it is given.** Neither its bytes nor its arrays: the channel
  server encodes it once for every client.
- **`"disconnected"` and `"behind"` are everything the document learns about the transport.**

### The ephemeral state

What [`ephemeralState`](./13-ephemeral-state.md) uses of a connection: one join per document,
under a random `sessionId`, which shows bytes under keys and is pushed what the other sessions
show.

```ts
type StateSyncLogEphemeralValue = {
  readonly sessionId: string
  readonly key: string
  readonly bytes: Uint8Array
}

type StateSyncLogEphemeralPush =
  // all there is: first after joining, and after each reconnection
  | { kind: "all"; values: readonly StateSyncLogEphemeralValue[] }
  // a session shows something else under a key, or nothing (null)
  | { kind: "value"; sessionId: string; key: string; bytes: Uint8Array | null }
  // a session left, or its connection was lost (`lost`): then it may come back
  | { kind: "left"; sessionId: string; lost: boolean }
  // pushes have stopped. They come back with an "all"
  | { kind: "disconnected" }
  // another join with the same `sessionId` replaced this one: its last push
  | { kind: "replaced" }
  // the document was deleted, restored or created, and every session is out: its last push
  | { kind: "ended" }

type StateSyncLogEphemeralMembership = {
  // never throws and is never retried: what is lost is sent again after the next "all"
  show(key: string, bytes: Uint8Array | null): void
  // `lost` if the connection was lost, instead of left. Only the first call counts
  leave(lost: boolean): void
}
```

- **The listener is never called before `joinEphemeral` returns.** The store takes the list
  and the listener in one step, so whatever is shown after it is in the list or comes after.
- **A session is never pushed what it shows itself.** The "all" has its own values too, so that
  a client that comes back can send what is missing or different, and take back what it no
  longer shows.
- **Joining again with the same `sessionId` replaces the earlier join**, which is pushed
  `"replaced"` and whose `show` and `leave` are then ignored, and keeps its values. A session id
  is of one client: two that join with the same one take it from each other without end.
- **When the document is deleted, restored or created, every session is out of it.** Each one is
  pushed `"ended"`, and what was joined is ignored from then on. A store or a wrapper of your own
  has to pass it on: without it, the protocol server leaves in the new document sessions that
  `access` allowed for the old one. A session that leaves while the others are being told may
  still be pushed it. A connection to a protocol server does not push it: the server joins the
  sessions again.
- **The store ignores what goes over its limits** (`maxEphemeralStateBytes`,
  `maxEphemeralStateKeys`), which it announces in the answer of `sync`. A session id or a key
  is a well-formed string (no lone surrogates) of 1 to 256 characters.
- **`lost` is not optional.** A wrapper that passes `leave: () => inner.leave()` would turn
  every cut into a departure: the others would take the session away at once, instead of
  waiting 5 s for it to come back.
- **Every connection has it.** A wrapper that leaves it out does not compile. A connection that
  cannot carry it returns a membership whose functions do nothing.

The protocol server keeps the joins of its channel, leaves them as lost when the channel goes
(`dispose`), and with a client that lags keeps only the last value of each session and key and
the departures, which it sends once the queue goes down. Each ping of the protocol client says
which sessions it has joined, and the server, which reads the channel in order, joins those it
lacks and leaves those the client no longer has: whatever join or leave was lost on a channel
that drops messages, or whatever it dropped by itself (the client went silent, the store failed
to join it, its document failed to open with the client not subscribed to it, the document
under the id is another one), is repaired at the next ping (the client sends one more after its
last session leaves). One whose document `access` refused waits for the next call for it, and
the client is not told. One whose document failed to open, or ended, with the client subscribed to it waits for the
document to open again. Only when another
channel takes the session does it tell the client at once, which joins again if that is still
its channel (once until its next ping: two clients that join with the same session id take it
from each other once per beat). A session that leaves (not as lost) before its document is open
on its channel still leaves the store once it is. Its messages are not pushes: they are not
counted by the heartbeat, and they never make a document read.

### Wrapping a connection

Advanced, and rarely needed in an application: it is mostly for tests and for diagnosing.

Since a connection is a plain object, it can be wrapped: to log, to measure, to simulate a bad
network in the tests of your application. A connection that can be cut:

```ts
function cuttable(inner: StateSyncLogConnection) {
  let online = true
  const listeners = new Set<(push: StateSyncLogPush) => void>()
  const joins = new Set<{ up(): void; down(): void }>()

  const call =
    <Args extends unknown[], Result>(fn: (...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      if (!online) {
        throw new StateSyncLogError("unavailable")
      }
      return fn(...args)
    }

  const connection: StateSyncLogConnection = {
    docId: inner.docId,
    sync: call(inner.sync),
    append: call(inner.append),
    commit: call(inner.commit),
    putBlobs: call(inner.putBlobs),
    touchBlobs: call(inner.touchBlobs),
    getBlobs: call(inner.getBlobs),
    joinEphemeral(sessionId, listener) {
      let membership: StateSyncLogEphemeralMembership | null = null
      const join = {
        // joined again, it is given the list
        up() {
          membership = inner.joinEphemeral(sessionId, listener)
        },
        // lost, not left: the others keep its values a while
        down() {
          membership?.leave(true)
          membership = null
          listener({ kind: "disconnected" })
        },
      }
      joins.add(join)
      if (online) {
        join.up()
      }
      return {
        show: (key, bytes) => membership?.show(key, bytes),
        leave(lost) {
          joins.delete(join)
          membership?.leave(lost)
          membership = null
        },
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      const unsubscribe = inner.subscribe((push) => {
        if (online) {
          listener(push)
        }
      })
      return () => {
        listeners.delete(listener)
        unsubscribe()
      }
    },
  }

  return {
    connection,
    setOnline(value: boolean) {
      online = value
      for (const listener of listeners) listener({ kind: value ? "behind" : "disconnected" })
      for (const join of joins) {
        if (value) {
          join.up()
        } else {
          join.down()
        }
      }
    },
  }
}
```

```ts
const link = cuttable(storeDoc.createConnection())
const doc = await StateSyncLogDoc.load<Board>({
  connection: link.connection,
  validate,
})

link.setOnline(false)
doc.getStatus().connection // "offline"
update(() => {
  draft(doc).tags.push("offline edit")
}) // waits in the outbox

link.setOnline(true)
await doc.whenSynced() // sent
```

<a id="store-storage"></a>

## Store storage

### `StateSyncLogStoreStorage`

What to implement to keep documents in another database (Postgres, DynamoDB, S3 for the
blobs...).

```ts
interface StateSyncLogStoreStorage {
  /**
   * Creates the document with its blobs, which are permanent, in one atomic step. Fails with
   * "alreadyExists", or with "missingBlob" if `root` is not among `blobs`.
   */
  createDoc(docId: string, args: StateSyncLogStorageCreateDocArgs): Promise<void>
  /**
   * The head as it is kept, field by field, with `lastIndex`, `requiredVersion` and the
   * incarnation of the document.
   */
  getHead(docId: string): Promise<StateSyncLogStorageHead | null>

  /**
   * Appends the transactions `firstSeq`, `firstSeq + 1`... of the session `client` that the
   * log does not have, in one atomic step:
   *
   * - The document remembers that session, with `seq` as its last one. If `firstSeq` is more
   *   than `seq + 1`, nothing is written (out of sequence). Otherwise the first
   *   `seq + 1 - firstSeq` entries are skipped (the log has them) and the rest appended.
   * - It does not remember it. If `baseIndex` is lower than `sweptIndex`, nothing is written
   *   (expired). Otherwise all of them are appended.
   *
   * The ones appended get consecutive indexes, all or none, and the writer is then remembered
   * with the seq and the index of the last one, written at `now`. With none to append nothing changes.
   * Every case answers with the entries appended, the receipt of the session after the call
   * (null if the document does not remember it), `sweptIndex` and the head version.
   *
   * Fails with "versionRequired" if `version` is lower than the one the document requires (the
   * error says which one that is, `requiredVersion`), with "unavailable" if it is higher or
   * if the document requires a version higher than the `version` of its head (it is being
   * upgraded), and with "historyMismatch" if `generation` is not the one of the storage or
   * `incarnation` the one of the document.
   */
  append(docId: string, args: StateSyncLogStorageAppendArgs): Promise<StateSyncLogStorageAppendResult>

  /**
   * Sets the version the document requires, also to a lower one, and resolves with whether
   * it was another one and with the incarnation of the document, read in the same step. Never
   * lower than the `version` of the head: fails with "invalidValue". Raising it as clients open
   * the document is `sync`'s to do.
   */
  setRequiredVersion(
    docId: string,
    version: number
  ): Promise<{ changed: boolean; incarnation: string }>

  /**
   * What a client needs to catch up, in one atomic step.
   *
   * With `write`, raises the version the document requires to `version` if that one is higher:
   * `raised` says whether it did. If the document requires a higher one afterwards, nothing
   * else is read and `log` is null. A `version` of null reads whatever version the document
   * requires, without `write`: nothing is raised, and `log` is there.
   *
   * Otherwise `log` has the last index of the log and a gapless run of entries from
   * `entriesAfter + 1` (`limit` is 1 at least). The run ends at the entry with which its bytes
   * reach `maxBytes` (so it has one entry at least), or has `limit` entries if the log has that
   * many. A reader knows where the log ends from its last index, not from the length of a run.
   * `at` is where the client is. It counts only if it is of the incarnation of the document:
   * otherwise, or if it is null, the client is answered from the head. `entriesAfter` is
   * `at.after` if `at` counts and the head covers no more than `at.after`, and the index the
   * head covers through otherwise. `head` is there unless it is the one the client has: when
   * `at` does not count, its version is not `at.headVersion`, or the run is not from
   * `at.after`. `receipts` has what the document remembers of each session of `clients` (null
   * for one it does not), and `sweptIndex` is the one of the document. `blobKeys` are keys of
   * permanent blobs of the document, whichever they are: as many as `args.maxBlobKeys`, or all
   * of them if it has fewer. `incarnation` is the one of the document, read in the same step.
   *
   * `at` of another incarnation raises nothing. With `expected`, the sync is for that
   * incarnation (null: for no document): under another one it fails with "historyMismatch",
   * before anything is read or raised.
   */
  sync(docId: string, args: StateSyncLogStorageSyncArgs): Promise<StateSyncLogStorageSyncResult>

  /**
   * If `expectedHeadVersion` is the current one: replaces the head, deletes the entries up to
   * `through`, makes the blobs in `keep` permanent and leaves those in `drop` expiring at
   * `dropAt`. It also forgets the writers last written before `forgetWritersBefore`, and
   * leaves `sweptIndex` at the highest index among them if that is more than it was. With
   * `forgetWritersBefore` null (a store whose window is `Infinity`) it forgets none.
   *
   * The new head has the `root`, the `through` and the `version` of the call, and a
   * `headVersion` one more than the one before. While the document requires a version higher
   * than the `version` of its head, a commit is taken only if `through` is the last index of the log: any other
   * resolves with `ok: false` and the head there is.
   *
   * Fails with "missingBlob" if a key in `keep` is missing or if `root` is not a permanent
   * blob once `keep` is applied, with "versionRequired" if `version` is lower than the one
   * the document requires, with "unavailable" if it is higher, and with "historyMismatch" if
   * `generation` is not the one of the storage, or if `incarnation` is not the one of the
   * document.
   */
  commit(docId: string, args: StateSyncLogStorageCommitArgs): Promise<StateSyncLogCommitResult>

  /** Deletes the document, its log, its writers and its blobs. Resolves with its incarnation. */
  deleteDoc(docId: string): Promise<{ incarnation: string }>

  /**
   * In one atomic step, gives the document the incarnation `incarnation`, and deletes the blobs
   * of the document that are not permanent: what went up for the one it had, and no head keeps.
   */
  resetIncarnation(docId: string, incarnation: string): Promise<void>

  /**
   * All of them in one atomic step. Never overwrites: of a blob that exists and is not
   * permanent, only the expiry is renewed. Fails with "historyMismatch", and puts nothing, if
   * `generation` is not the one of the storage or `incarnation` the one of the document.
   */
  putBlobs(docId: string, args: StateSyncLogStoragePutBlobsArgs): Promise<void>
  /**
   * In one atomic step: of the blobs under `keys` that exist and are not permanent, the expiry
   * becomes `expiresAt`. Resolves with the keys that have no blob, in their order. Fails as
   * `putBlobs` does for its `generation` and its `incarnation`.
   */
  touchBlobs(docId: string, args: StateSyncLogStorageTouchBlobsArgs): Promise<StateSyncLogBlobKey[]>
  /** A document that does not exist has no blobs. */
  getBlob(docId: string, key: StateSyncLogBlobKey): Promise<Uint8Array | null>
  /** Deletes the blobs whose expiry is not after `now`, of every document. */
  deleteExpiredBlobs(now: number): Promise<void>

  /**
   * The generation of the store: one id for the whole storage, not per document. Stores
   * `candidate` if there is none, or if `replace` is set, and resolves with the one stored.
   * Atomic: two servers that ask at once over an empty storage get the same id.
   */
  generation(args: { candidate: string; replace: boolean }): Promise<string>
}

type StateSyncLogStorageCreateDocArgs = {
  root: StateSyncLogBlobKey // the chunk the initial state hangs from: one of `blobs`
  codecId: string // kept as it is for the life of the document
  version: number // the version of the code that creates it, which it also requires
  incarnation: string // an id the document never had, nor any document of that id
  blobs: readonly StateSyncLogBlob[] // the chunks of the initial state
}

type StateSyncLogStorageHead = StateSyncLogHeadInfo & { incarnation: string }

type StateSyncLogStorageSyncArgs = {
  version: number | null
  write: boolean
  at: { incarnation: string; headVersion: number; after: number } | null
  expected?: string | null
  limit: number
  maxBytes: number
  maxBlobKeys: number // how many keys of permanent blobs to give at most. 0: none
  clients: string[]
}

type StateSyncLogStorageSyncResult = {
  incarnation: string
  requiredVersion: number
  raised: boolean
  log: {
    lastIndex: number
    head: StateSyncLogHeadInfo | null
    entriesAfter: number
    entries: StateSyncLogEntry[]
    receipts: (StateSyncLogReceipt | null)[]
    sweptIndex: number
    blobKeys: StateSyncLogBlobKey[]
  } | null
}

type StateSyncLogStorageAppendArgs = StateSyncLogAppendArgs & { now: number }

// `entries` are the ones it appended (maybe none), and the rest what the document has of the
// session afterwards (`receipt`: null if nothing), its `sweptIndex` and its head version
type StateSyncLogStorageAppendResult = StateSyncLogAppendResult & { entries: StateSyncLogEntry[] }

type StateSyncLogStorageCommitArgs = StateSyncLogCommitArgs & {
  dropAt: number
  // null: forget no writer (a store whose offlineWindowMs is Infinity)
  forgetWritersBefore: number | null
}

type StateSyncLogStoragePutBlobsArgs = StateSyncLogPutBlobsArgs & { expiresAt: number }

type StateSyncLogStorageTouchBlobsArgs = StateSyncLogTouchBlobsArgs & { expiresAt: number }
```

Each call takes a `StateSyncLogStorage<Call>Args` and, where it answers more than the head or
the keys, resolves with a `StateSyncLogStorage<Call>Result`. `StateSyncLogAppendArgs`,
`StateSyncLogCommitArgs`, `StateSyncLogPutBlobsArgs`, `StateSyncLogTouchBlobsArgs`,
`StateSyncLogEntry` and
`StateSyncLogReceipt` are the ones of
[the connection contract](#the-connection-contract).

**The head.** A document keeps its head as fields, not as bytes:

| Kept | What it is |
| --- | --- |
| `headVersion` | Which head it is (1 at `createDoc`, one more with each commit) |
| `root` | The key of the blob its state hangs from. Always a permanent blob |
| `codecId` | Given at `createDoc`, never changed |
| `version` | The version of the code that made the head: the `version` of `createDoc`, then the `version` of each commit |
| `through` | The index the head covers the log up to |
| `requiredVersion` | The version a write has to say. The `version` of `createDoc` at first; raised by a `sync` with `write`, set by `setRequiredVersion`. Never below the `version` of the head |
| `incarnation` | An id of the document, not of the head: given at `createDoc`, replaced by `resetIncarnation`, never changed otherwise. A write says the one it is for |

The storage compares the two versions and nothing else: while `requiredVersion` is above
the `version` of the head, it appends nothing and takes only a commit through the last index.

**The writers.** Next to its log, a document keeps one row for each session that wrote, and
one number:

| Kept | What it is |
| --- | --- |
| Writer row, by `client` | `seq`: the number of the last transaction of that session in the log. `index`: where that entry is. `time`: the `now` of the append that wrote it |
| `sweptIndex` | The highest `index` among the rows a commit has forgotten. 0 in a new document |

`append` reads and writes the row of its session, `sync` reads the rows it is asked about,
`commit` forgets the old ones, and `deleteDoc` deletes them with the document. They outlive
the entries a commit deletes: a row is the proof that a transaction is in the document after
its entry is gone. A store whose `offlineWindowMs` is `Infinity` gives `commit` a
`forgetWritersBefore` of `null`: it forgets no row, and `sweptIndex` does not move, so the rows
of every session that ever wrote stay.

The contract:

- **Every call is atomic for its document.** `append` reads the writer row, gives consecutive
  indexes to all the entries it appends or to none, and writes the row, in one step: two
  calls with the same transactions append them once. `commit` is a compare-and-swap on the
  version of the head, and forgets the writers in the same step. The checks of `version`
  against the required one, and of the required one against the `version` of the head, are part
  of it too, so that nothing written by older code lands after the version went up, and
  nothing at all lands behind the commit that upgrades the document.
- **The generation and the incarnation are checked in the transaction that writes.**
  `append`, `commit`, `putBlobs` and `touchBlobs` say the generation and the incarnation they
  are for, and fail with `"historyMismatch"` and write nothing if they are not the ones the
  storage holds, read in that same transaction. The error says the ones it holds (`history`:
  the generation, and the incarnation of the document, null for none), so that the client ends
  at once instead of waiting to read. Checked before it, a write for the history
  before a restore could land in the one after, and the chunks a client uploads for a document
  that was deleted could land in the one created again under its id.
- **So is the incarnation a `sync` is for.** A `sync` with `expected` looks at the incarnation
  in the step that reads, before it raises the required version. The protocol server syncs
  through what `access` decided for one document: checked apart, a sync could answer for, or
  raise the version of, the document created again under its id. A `getBlob` needs no such
  step: a blob is the one its key asks for, and the protocol server reads the incarnation (`getHead`) once the
  blobs are read to tell whether they were of the document it serves.
- **A reset incarnation leaves nothing of the one before that no head keeps.**
  `resetIncarnation` deletes the blobs of the document that are not permanent in the step
  that changes the id: chunks that went up for the old incarnation are not kept by a commit of
  the new one.
- **An append that writes nothing is answered.** It resolves, with no entries. Only
  `"notFound"`, `"versionRequired"`, `"historyMismatch"`, `"missingBlob"`, `"invalidValue"` and
  `"unavailable"` are thrown.
- **Calls on a document that does not exist fail with `"notFound"`**, except `getHead` (which
  returns `null`), `getBlob` and `deleteExpiredBlobs`. Blobs go up for a document that exists:
  the ones of its first state go in with `createDoc`. A database whose transactions are too
  small for all of them (DynamoDB takes 100 items, or 4 MB, in one) writes them in stages
  inside its own `createDoc`: first each batch with an expiry, as `putBlobs` would, then the
  document in one transaction that makes them permanent. A `createDoc` that fails half way
  leaves blobs that expire, and no document.
- **An `append` that fails with anything but a refusal may have been written.** A database
  whose answer is lost does that. The store takes it so for any error that is not a
  `StateSyncLogError` with a code other than `"unavailable"`: it tells the connections of the
  document to read, at the first such failure, and once more when a read is answered again if
  others failed meanwhile. The same goes for a `commit`, a `deleteDoc`, a `setRequiredVersion`
  and a `sync` that writes. So throw `"notFound"` or `"versionRequired"` only when nothing was
  written.
- **An error of the database can be thrown as it is.** A connection of the store gives its
  caller anything that is not a `StateSyncLogError` as `"unavailable"`, with what the storage
  threw as its `cause`: the client retries, and the server can log why.
- **Times come from the store** (`now`), never from the storage's own clock.
- **`append` resolves with the entries it appended**, which may be fewer than it was given, or
  none, each with the bytes it was given (the same objects and not copies of them), the
  `client` of the call and its `seq`. It is how the protocol server knows the entries a client has just sent,
  so as not to send them back to it: with copies everything works, and those bytes travel
  twice.
- **Bytes are never written to once they are handed over**, in either direction. A storage
  may keep the buffer it is given without copying it, and may return the one it holds: the
  store, the transports and the documents only read them. Code that calls a connection or a
  storage directly keeps to the same rule: a buffer passed to `append` or `putBlobs` is not
  used again for something else.
- **Forgetting writers costs what it forgets.** Give the rows an index on `time`, so that a
  commit does not read every writer of the document.
- **The sweep is of the whole storage.** `deleteExpiredBlobs` takes no document: the store
  calls it after each commit, and from a timer when the blobs it was given are due to expire
  ([`store.dispose`](./07-server.md#storedispose-void)). Give it an index on the expiry, so
  that it costs what expires and not what there is.
- **The generation lives with the data.** It is in what a backup copies, and it is the same
  for every server over the storage. In SQL: a table of one row, `INSERT ... ON CONFLICT DO
  NOTHING` (or an upsert with `replace`) and a `SELECT`, in one transaction.

```ts
class PostgresStoreStorage implements StateSyncLogStoreStorage {
  async append(
    docId: string,
    { generation, incarnation, client, firstSeq, baseIndex, entries, now }: StateSyncLogStorageAppendArgs
  ): Promise<StateSyncLogStorageAppendResult> {
    return this.transaction(async (sql) => {
      const [store] = await sql`SELECT generation FROM store`
      const [doc] = await sql`
        SELECT last_index, head_version, swept_index, incarnation
        FROM docs WHERE id = ${docId} FOR UPDATE`
      // the refusal says the history the storage is on
      const history = { generation: store.generation, incarnation: doc?.incarnation ?? null }
      if (store.generation !== generation) {
        throw new StateSyncLogError("historyMismatch", undefined, { history })
      }
      if (!doc) {
        throw new StateSyncLogError("notFound")
      }
      if (doc.incarnation !== incarnation) {
        throw new StateSyncLogError("historyMismatch", undefined, { history })
      }
      // ... "versionRequired" if the document requires a higher version, "unavailable" if it
      // requires a lower one, or one higher than the `version` of its head
      const headVersion = doc.head_version
      const sweptIndex = doc.swept_index
      const [writer] = await sql`
        SELECT seq, index FROM writers WHERE doc_id = ${docId} AND client = ${client}`

      let skip = 0
      if (writer) {
        skip = writer.seq + 1 - firstSeq
        if (firstSeq > writer.seq + 1 || skip >= entries.length) {
          // one before them is missing, or the log has them all: nothing changes
          return { entries: [], receipt: writer, sweptIndex, headVersion }
        }
      } else if (baseIndex < sweptIndex) {
        // it cannot tell whether it has them
        return { entries: [], receipt: null, sweptIndex, headVersion }
      }

      const appended = entries.slice(skip).map((bytes, i) => ({
        index: doc.last_index + 1 + i,
        client,
        seq: firstSeq + skip + i,
        bytes,
      }))
      const last = appended[appended.length - 1]
      const receipt = { seq: last.seq, index: last.index }
      // insert `appended`, update last_index, and upsert the writer row with `receipt` and
      // `time: now` ...
      return { entries: appended, receipt, sweptIndex, headVersion }
    })
  }
  // ...
}

const store = new StateSyncLogStore({ storage: new PostgresStoreStorage(pool) })
```

### Testing a storage

The provided storages (memory, and SQLite in memory and on a file) pass one suite,
[storeStorageContract.ts](../packages/state-sync-log/test/storeStorageContract.ts). Run yours
through it:

```ts
import { describeStoreStorage } from "./storeStorageContract"

describeStoreStorage("postgres", async () => {
  const storage = new PostgresStoreStorage(testPool)
  return {
    storage,
    reopen: async () => new PostgresStoreStorage(testPool), // optional: tests that data survives
    cleanup: async () => truncateAll(testPool),
  }
})
```

### What a storage does not solve

The pushes. The store pushes new entries to the connections **of its own process**. With
several server processes over one database, each process must also learn about the entries the
others appended (a `LISTEN/NOTIFY`, a pub/sub channel). That part is not included.

<a id="local-persistence"></a>

## Local persistence

### `StateSyncLogLocalPersistence`

What to implement to keep the local copy somewhere else (SQLite in a mobile app, the storage of
a browser extension...). It is a store of bytes under a key, per document: what the keys and the
bytes mean (the state, the log entries, the outbox) is the library's business, and it can change
without touching an adapter. Any key-value store with transactions will do: the keys need no
order.

```ts
interface StateSyncLogLocalPersistence {
  /** Every record of the document, in any order, each with the bytes it was stored with. */
  load(docId: string): Promise<StateSyncLogLocalRecord[]>
  /**
   * One transaction, all or nothing: reads what `request.read` says, calls `request.plan`
   * with it and applies the writes it returns, in order. `plan` is given, in any order, every
   * record of the document with "records", the key of every record with "keys", and nothing
   * with "nothing".
   */
  write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void>
}

type StateSyncLogLocalWriteRequest =
  | { read: "nothing"; plan: () => StateSyncLogLocalWrite[] }
  | { read: "keys"; plan: (keys: string[]) => StateSyncLogLocalWrite[] }
  | { read: "records"; plan: (records: StateSyncLogLocalRecord[]) => StateSyncLogLocalWrite[] }

type StateSyncLogLocalRecord = { key: string; bytes: Uint8Array }

type StateSyncLogLocalWrite =
  /** Stores the record, in place of the one under that key if there is one. */
  | { kind: "put"; key: string; bytes: Uint8Array }
  /** Deletes the record under that key, if there is one. */
  | { kind: "delete"; key: string }
```

The contract:

- **A `write` is atomic: all of its writes are stored, or none is.** Also when `plan` throws,
  when the quota runs out half way, and when the tab or the process ends in the middle. If it
  cannot store them all it rejects and leaves the storage as it was; the document repeats a
  `write` that failed. This is what a transaction of IndexedDB or SQLite gives. A storage without
  transactions (`localStorage` key by key, one file per record, a remote key-value service) is
  not enough as it is: the state is kept as many records that only make sense together, and half
  a batch is a copy that cannot be opened.
- **What is stored is what comes back.** `load` returns each record with exactly the bytes it was
  given, and only records that a finished `write` stored. The document does not check it: the
  records carry no checksum, and the storage is trusted as the memory of the process is. An
  adapter that returns other bytes may make the document show a wrong state.
- **What `plan` is given is read in the transaction that writes.** Two tabs share the storage,
  and what one writes depends on what the other left: with the keys read beforehand, each could
  delete a piece the other counts on, and with the records read beforehand, an edit another tab
  stored in between would be deleted without anybody having seen it. `plan` is synchronous so
  that it fits in a transaction of IndexedDB. Most writes ask for "nothing"; "keys" is for the
  cleanup after a snapshot, and "records" for the rare cleanup after a deleted document or a
  restored backup, so the cheap read is worth having.
- **Keys are short ASCII strings**, different in upper and lower case.
- **`load` gives its own copy of the bytes**, and `write` keeps a copy of the ones it is given.
- **The document never calls `write` while another `write` of its own is in flight.**

A complete adapter in memory, which is also a good start for a real one:

```ts
class MemoryLocalPersistence implements StateSyncLogLocalPersistence {
  private readonly docs = new Map<string, Map<string, Uint8Array>>()

  async load(docId: string) {
    return [...(this.docs.get(docId) ?? [])].map(([key, bytes]) => ({ key, bytes: bytes.slice() }))
  }

  async write(docId: string, request: StateSyncLogLocalWriteRequest) {
    // a copy that replaces the stored one at the end: all or nothing
    const records = new Map(this.docs.get(docId))
    let writes: StateSyncLogLocalWrite[]
    if (request.read === "keys") {
      writes = request.plan([...records.keys()])
    } else if (request.read === "records") {
      writes = request.plan([...records].map(([key, bytes]) => ({ key, bytes: bytes.slice() })))
    } else {
      writes = request.plan()
    }
    for (const write of writes) {
      if (write.kind === "put") {
        records.set(write.key, write.bytes.slice())
      } else {
        records.delete(write.key)
      }
    }
    this.docs.set(docId, records)
  }
}
```

In SQLite it is one table, `(doc_id, key, bytes)` with the first two as primary key, and each
write is one statement: see `StateSyncLogSqliteLocalPersistence`.

The interface is only what a document calls. The two persistences of the library also have
`clear(docId)`, which deletes the local copy of a document, and `close()`, which lets go of the
database: they are for the application, which holds the concrete class, and an adapter of your
own needs neither.

What the document does with it, so the adapter does not have to:

- **It writes little.** A snapshot goes in chunks, and only the chunks that changed are written:
  on a board of 3000 cards (1.3 MB), editing one rewrites about 30 KB.
- **It does not count on what it has not checked.** A copy written by other code, one it could
  not read, or one a failed write may have left half done is written whole the next time, so a
  missing piece does not stay missing.
- **It keeps what belongs together apart.** The keys carry the generation of the store and the
  incarnation of the document, and the ones of a head its number too, so a tab that was
  offline while a backup was restored, or while the document was deleted and created again
  under its id, does not mix its records with the ones of the document there is now. The tabs of a device share
  the copy: none owns it.
- **It batches.** Edits return before they are on disk; `doc.whenPersisted()` waits for them.
- **It survives a failing disk**: it goes on in memory, reports `{ kind: "persistence" }` through
  `subscribeFault`, and retries with a growing wait.
