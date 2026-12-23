# 8. Connections and transports

[Index](./README.md) · Previous: [The server](./07-server.md) · Next: [Versions and migrations](./09-versions.md)

## Overview

A `StateSyncLogDoc` never touches the network. It talks to **one object**, a `StateSyncLogConnection`,
which is bound to one document and has eight functions that carry opaque bytes.

There are four ways to get one, from the most to the least done for you:

| | You write | Use it when |
| --- | --- | --- |
| `storeDoc.createConnection()` | Nothing | The store is in the same process: tests, demos |
| `state-sync-log/websocket` | Opening the socket server | Almost always |
| `state-sync-log/protocol` | A channel: `send` and `onMessage` | Something that is not a WebSocket: a `MessagePort`, WebRTC, a TCP socket |
| Your own `StateSyncLogConnection` | Its eight functions | Request/response transports (HTTP + SSE), or wrapping another connection |

The layers, each one built on the one below:

```
StateSyncLogWebSocketClient / StateSyncLogWebSocketServer   a WebSocket, with reconnection
StateSyncLogProtocolClient / StateSyncLogProtocolServer       any channel of binary messages
StateSyncLogConnection                                      the contract
```

Who is responsible for what when the network fails:

| | Responsible |
| --- | --- |
| Reconnecting the transport | The transport (`StateSyncLogWebSocketClient` does it) |
| Retrying calls, catching up, sending the outbox again | The document |
| Closing the transport | Whoever opened it. `doc.dispose()` does not |

## WebSocket

### Client: `new StateSyncLogWebSocketClient(options)`

```ts
import { StateSyncLogWebSocketClient } from "state-sync-log/websocket"

const socket = new StateSyncLogWebSocketClient({ url: "wss://example.com/sync" })
// nothing to await: documents can be loaded right away

const board = await StateSyncLogDoc.load<Board>({
  connection: socket.createConnection("board-1"),
  validate,
})
const chat = await StateSyncLogDoc.load<Chat>({
  connection: socket.createConnection("chat-1"), // same socket
})

// when the application is done with the server
board.dispose()
chat.dispose()
socket.close()
```

One socket carries every document of the client: opening twenty documents is one socket.

Options:

```ts
new StateSyncLogWebSocketClient({
  // a function is called on every attempt: the place to put a fresh token
  url: async () => `wss://example.com/sync?token=${await getToken()}`,
  retry: backoff(), // the wait before the next attempt to connect. This is the default
  // a call to the server with no answer after this long fails as "unavailable", and the document retries it
  callTimeoutMs: 30_000,
  // a socket that carries nothing for this long is pinged, and replaced if it stays silent as long again. 0: never
  heartbeatMs: 20_000,
  // a message longer than this goes in pieces. See "Long messages" below
  maxMessageBytes: 16_384,
  WebSocket: WebSocketFromWs, // default: globalThis.WebSocket
})
```

#### The heartbeat

A socket can die without a `close` event: a laptop that changes network, a proxy that drops an
idle connection. A document that only reads would then stay on what it had, since nothing it
does would fail. So the client watches the socket: every `heartbeatMs` it sends a ping, and
when a whole beat goes by after a ping with nothing from the server it closes the socket
and connects again, as after any disconnection. A dead socket is found between one and two
times `heartbeatMs` after it died.

The answer to a ping also says how many pushes the server has sent on that socket. A client
that has counted another number lost one, and tells its documents to catch up: a push that is
lost on a socket that stays up costs one beat at most.

The client is the one that starts it, and the server only answers: it keeps no timer and no
state for it, with whatever library the server is made.

The [ephemeral state](./13-ephemeral-state.md) is the one exception. While a document of the
client uses it, the server looks every 30 s at whether it heard anything from the socket, and
after three looks in a row that heard nothing it takes the client off the others' lists, as if
the socket had closed (the next ping of the client, if it is still there, joins it again). So
the client pings at least every 30 s while it is joined, also with `heartbeatMs: 0` or above
30 s; with the default of 20 s that is no message more. The server counts looks and not time: a
process that was blocked a while does not give everybody up before reading what already came.

The other half, the server dropping the socket of a client that died, is left to your
WebSocket server, which has it already: the pings of the WebSocket protocol, which every
browser answers by itself (`socket.ping()` and the `"pong"` event in `ws`, `idleTimeout` in
uWebSockets.js), or the idle timeout of the proxy in front. With `ws` you have to send them:
[The server](./07-server.md#serving-connections-over-a-websocket) has the code. Until the socket
is dropped, what the server holds for that client stays under `maxUnsentBytes`.

#### `retry: (info: StateSyncLogRetryInfo) => number | false`

Called after each failed attempt to connect. It returns the milliseconds to wait before the
next one, or `false` to give up.

| | |
| --- | --- |
| `attempt` | Attempts failed in a row: 1 the first time. A socket that the server accepts and closes at once is a failed attempt too: the count starts again when the server answers something, or the socket stays open for 5 seconds |
| `elapsedMs` | Milliseconds since the first of those failures |
| `closeCode`, `closeReason` | The code and the reason the server closed the socket with, when it gave them |

```ts
// your own: every 2 seconds, and give up after 5 minutes
const socket = new StateSyncLogWebSocketClient({
  url,
  retry: ({ elapsedMs }) => {
    if (elapsedMs > 5 * 60_000) {
      return false
    }
    return 2000
  },
})
```

#### A socket the server refuses

A socket that closes is one the client connects again: that is what a server that restarts
needs. A server that does not want the client back (it is not who it says, it may not be
here, whatever the reason) says so when it closes it, and the client stops trying:

```ts
import {
  StateSyncLogWebSocketClient,
  StateSyncLogWebSocketServer,
  refuseWebSocket,
} from "state-sync-log/websocket"

// server
new WebSocketServer({ port: 8080 }).on("connection", (socket, request) => {
  const user = userOf(request)
  if (!user) {
    refuseWebSocket(socket, "log in again")
    return
  }
  new StateSyncLogWebSocketServer({ socket, store })
})

// client
const socket = new StateSyncLogWebSocketClient({
  url: async () => `wss://example.com/sync?token=${await getToken()}`,
  onRefused: (reason) => {
    showLogin(reason) // and, once logged in: socket.reconnect()
  },
})
```

| | |
| --- | --- |
| `refuseWebSocket(socket, reason?)` | Closes the socket with the code that means "do not connect again by yourself" (`REFUSED_CLOSE_CODE`, 4000). `reason` is a text of 123 bytes at most |
| `onRefused(reason)` | Called on the client. `retry` is not asked, and nothing is tried until `socket.reconnect()` |
| Any other close | An attempt that failed: `retry` decides, and gets the `closeCode` and `closeReason` if there were any |

Meanwhile the documents stay `"offline"` and keep taking edits, as in any disconnection. With
a server whose sockets do not have the standard `close(code, reason)` (uWebSockets.js), close
with the code yourself: `ws.end(REFUSED_CLOSE_CODE, "log in again")`.

The other places a server can refuse:

| Where | What the client sees |
| --- | --- |
| In `access(docId)`, by throwing `"unauthorized"` | `load` rejects with `"unauthorized"`, for that document only. The socket stays up for the others |
| By refusing the handshake (an HTTP 401) | Nothing that tells it apart from a server that is down: a browser does not let the page see the status. The socket retries as `retry` says |

#### `backoff(options?): StateSyncLogRetry`

Makes the usual ones, so that most applications do not write a function:

```ts
import { StateSyncLogWebSocketClient, backoff } from "state-sync-log/websocket"

// 500 ms, 1 s, 2 s, ... up to 30 s, each wait shortened at random by up to half, for ever
backoff()
backoff({ jitter: 0 }) // the same, with exact waits
backoff({ minMs: 2000, factor: 1, jitter: 0 }) // every 2 seconds
backoff({ maxElapsedMs: 5 * 60_000 }) // give up after 5 minutes
```

| Option | Default | |
| --- | --- | --- |
| `minMs` | `500` | The wait after the first failure |
| `maxMs` | `30_000` | The longest wait |
| `factor` | `2` | What the wait is multiplied by after each failure. `1` is a constant wait |
| `jitter` | `0.5` | The part of each wait that is random, from 0 to 1. It keeps the clients of a server that restarts from coming back all at the same moment |
| `maxRetries` | no limit | How many times in a row it tries again. `0` gives up at the first failure |
| `maxElapsedMs` | never | Give up when it has been failing for this long |

After giving up nothing is lost: the documents stay `"offline"` and keep taking edits, as in
any disconnection. The socket tries again when it is told to:

#### `socket.reconnect(): void`

Tries to connect now, if the socket is waiting for its next attempt or has given up. It does
nothing while a socket is open or opening.

```ts
window.addEventListener("online", () => socket.reconnect())
retryButton.addEventListener("click", () => socket.reconnect())
```

### Server: `new StateSyncLogWebSocketServer({ socket, store, access?, maxUnsentBytes?, maxMessageBytes? })`

The server side of **one socket**: make one for each client that connects. It is not the
server that listens for sockets; that one is yours (the `ws` package, Bun, Deno...).

It serves, over that socket, the documents its client asks for, until the socket closes or
`dispose()` is called, which does not close the socket. For each document it reads in `store` which document is under the id, asks
`access` what the client may do with it, and serves it through
`store.doc(docId).createConnection({ readOnly })`
([The server](./07-server.md#serving-connections-over-a-websocket)): also when the same client
has the document open with two versions of its code, which share that connection
([below](#two-versions-of-the-code-on-one-channel)). A `StateSyncLogStore` is a `store`; so is
anything with `incarnationOf(docId)` and `doc(docId).createConnection(options)`.

```ts
import { StateSyncLogWebSocketServer } from "state-sync-log/websocket"

webSocketServer.on("connection", (socket) => {
  new StateSyncLogWebSocketServer({
    socket,
    store,
    access: (docId) => ({ readOnly: false }), // default: anyone may edit
    maxUnsentBytes: 1024 * 1024, // default
    maxMessageBytes: 16_384, // default
  })
})
```

It works with the socket of the `ws` package and with the standard `WebSocket` of Node, Deno,
Bun and browsers; it does not depend on any of them.

A slow client (more than `maxUnsentBytes` queued) stops being sent new entries and commits and, when its
queue goes down, is told to catch up. The server does not buffer without limit for anybody.

### Long messages

WebSocket servers, proxies and hosted services refuse a message above a size of their own, and
most close the socket when one arrives: 16 KB by default in uWebSockets.js, 1 MB in socket.io
and in most hosted services, 100 MB in `ws`. A document sends messages of many sizes: one edit
is some tens of bytes, a pasted text is as long as the text, and a chunk of the state or a
batch of entries may be a megabyte.

So each side of a channel sends a message longer than `maxMessageBytes` as pieces of that size
at most, and the other side puts them back together. It is part of the protocol of the channel,
not of the socket: it works the same over any `StateSyncLogMessageChannel`.

| | |
| --- | --- |
| Default | `16_384` on both sides, which every server above takes as it comes |
| Each side has its own | It is the size of what that side sends; a side reads pieces of any size |
| Raise it | When your server and what is in front of it take more: fewer, longer messages |
| A piece is lost | The message it was part of is dropped, as a lost message is: the call it belonged to times out and is made again |

A document also keeps what it sends in one call small: one `append` carries the edits that fit
in a megabyte, and the rest go in the next.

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
  // optional (e.g. a getter over `bufferedAmount`): lets the server cap slow clients
  readonly unsentBytes?: number
}
```

### `new StateSyncLogProtocolClient(options)` and `new StateSyncLogProtocolServer(options)`

The two ends. This example puts the store in one thread and a document in another, joined by a
`MessageChannel`; a WebRTC data channel or a `SharedWorker` port look the same.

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
document would wait for that answer for ever.

`onUnresponsive` is for the channel that dies without telling anybody. With it, the client
sends a ping when nothing has come from the server for `heartbeatMs`, and calls it when
nothing comes for as long again. The server end answers the pings by itself. A channel that
cannot die in silence (a `MessagePort`, a `SharedWorker`) does not need it.

While a document listens, the client pings at every beat, with or without `onUnresponsive`:
the answer says how many pushes the server end has sent, and a client that has counted
another number sends a `"behind"` to every document. That is what finds a push lost on a
channel that stays up. `heartbeatMs: 0` turns both off.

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

### Two versions of the code on one channel

Two documents with the same `docId` over one client usually run the same code. When they do
not (two bundles of an application sharing a socket while it is being updated), each one is
held to its own version: every `sync`, `append` and `commit` says the version of the code that
makes it, and the server end keeps nothing about either. So the newer one stops the older
one, as it would over two sockets, and what the older one sends from then on is refused
instead of being taken as written by the newer code.

## The version of the protocol

The messages of `state-sync-log/websocket` and `state-sync-log/protocol` carry the version of
their protocol, so a client and a server on different versions of the library find out instead
of misreading each other. Nothing has to be configured.

| Who is older | What happens |
| --- | --- |
| The client | Its calls fail with `"versionRequired"`: `load` rejects with it, and a document that was loaded stops with `stopped: { reason: "versionRequired", requiredVersion: null }`. Pending edits are kept. The application has to load newer code, as when the rules change ([Versions and migrations](./09-versions.md)) |
| The server | The calls of the client fail with `"unavailable"`: its documents stay `"offline"` and retry until the server is updated |

So a release that changes the protocol is deployed to the server first, and the server keeps
speaking the previous protocol for as long as old clients are to be served. There is only one
protocol so far.

## The connection contract

Advanced: most applications use the WebSocket classes above and never see this.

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
to join it, its document failed to open, the document under the id is another one), is repaired
at the next ping (the client sends one more after its last session leaves). One whose document
`access` refused waits for the next call for it. Only when another channel takes the session
does it tell the client at once, which joins again if that is still its channel (once until its
next ping: two clients that join with the same session id take it from each other once per
beat). A session that leaves (not as lost) before its document is open on its channel still
leaves the store once it is. Its messages are not pushes: they are not counted by the heartbeat,
and they never make a document read.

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
