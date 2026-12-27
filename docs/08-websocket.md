# 8. The WebSocket transport

[Index](./README.md) · Previous: [The server](./07-server.md) · Next: [Versions and migrations](./09-versions.md)

## Overview

A `StateSyncLogDoc` never touches the network. It talks to **one object**, a `StateSyncLogConnection`,
which is bound to one document. `state-sync-log/websocket` makes them over a WebSocket that
connects again by itself, which is what almost every application uses:

| | Where | What it is |
| --- | --- | --- |
| `StateSyncLogWebSocketClient` | Client | One socket for all the documents of the client |
| `StateSyncLogWebSocketServer` | Server | The server side of one socket |

In tests and demos, with the store in the same process, `storeDoc.createConnection()` gives a
connection with no network at all. For something that is not a WebSocket, see
[Your own transport and storage](./11-custom-transport-and-storage.md).

Who is responsible for what when the network fails:

| | Responsible |
| --- | --- |
| Reconnecting the socket | `StateSyncLogWebSocketClient` |
| Retrying calls, catching up, sending the outbox again | The document |
| Closing the socket | Whoever opened it. `doc.dispose()` does not |

## Client: `new StateSyncLogWebSocketClient(options)`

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
  // a call to the server with no answer after this long fails as "unavailable", and the document retries it.
  // While something arrives the time starts again, until the server has had the call for this long.
  // The answers to the pings count: with the defaults, a call whose answer was lost fails in 70 to 90 s.
  // It also starts again when the first socket opens, for a call made before
  callTimeoutMs: 30_000,
  // a socket that carries nothing for this long is pinged, and replaced if it stays silent as long again. 0: never
  heartbeatMs: 20_000,
  // a message longer than this goes in pieces. See "Long messages" below
  maxMessageBytes: 16_384,
  WebSocket: WebSocketFromWs, // default: globalThis.WebSocket
})
```

### The heartbeat

A socket can die without a `close` event: a laptop that changes network, a proxy that drops an
idle connection. A document that only reads would then stay on what it had, since nothing it
does would fail. So the client watches the socket: every `heartbeatMs` it sends a ping, and
when a whole beat goes by after a ping with nothing from the server it closes the socket
and connects again, as after any disconnection. A dead socket is found between one and two
times `heartbeatMs` after it died.

A slow connection is not a dead one. Long messages travel in pieces of 16 KB, and every piece that
arrives, in either direction, gives more time to what is waiting: a large document loads, and a
large change is saved, over a connection of 1 or 2 KB/s, if slowly. With `heartbeatMs: 0` only the
answer to another call gives more time, so a call that takes longer than `callTimeoutMs` to arrive
fails.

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

### `retry: (info: StateSyncLogRetryInfo) => number | false`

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

### A socket the server refuses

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

### `backoff(options?): StateSyncLogRetry`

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

### `socket.reconnect(): void`

Tries to connect now, if the socket is waiting for its next attempt or has given up. It does
nothing while a socket is open or opening.

```ts
window.addEventListener("online", () => socket.reconnect())
retryButton.addEventListener("click", () => socket.reconnect())
```

## Server: `new StateSyncLogWebSocketServer({ socket, store, access?, maxUnsentBytes?, maxMessageBytes? })`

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

When the rights of its user change, `recheckAccess(docId?)` asks `access` again without closing
the socket ([The server](./07-server.md#when-the-rights-of-a-user-change)).

It works with the socket of the `ws` package and with the standard `WebSocket` of Node, Deno,
Bun and browsers; it does not depend on any of them.

A slow client (more than `maxUnsentBytes` queued) stops being sent new entries and commits and, when its
queue goes down, is told to catch up. The server does not buffer without limit for anybody.

## Long messages

WebSocket servers, proxies and hosted services refuse a message above a size of their own, and
most close the socket when one arrives: 16 KB by default in uWebSockets.js, 1 MB in socket.io
and in most hosted services, 100 MB in `ws`. A document sends messages of many sizes: one edit
is some tens of bytes, a pasted text is as long as the text, and a chunk of the state or a
batch of entries may be a megabyte.

So each side of a channel sends a message longer than `maxMessageBytes` as pieces of that size
at most, and the other side puts them back together. It is part of the protocol of the channel,
not of the socket: it works the same over
[any other channel](./11-custom-transport-and-storage.md#any-other-channel).

| | |
| --- | --- |
| Default | `16_384` on both sides, which every server above takes as it comes |
| Each side has its own | It is the size of what that side sends; a side reads pieces of any size |
| Raise it | When your server and what is in front of it take more: fewer, longer messages |
| A piece is lost | The message it was part of is dropped, as a lost message is: the call it belonged to times out and is made again |

A document also keeps what it sends in one call small: one `append` carries the edits that fit
in a megabyte, and the rest go in the next.

## Two versions of the code on one channel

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
