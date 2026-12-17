# 1. Getting started

[Index](./README.md) · Next: [Reading the state](./02-reading-state.md)

## Overview

An application built on `state-sync-log` has three parts:

- **Shared code**: the type of the state and the rules that say which states are valid.
- **A server**: it holds the documents and puts the transactions of each one in order. It never
  reads your state and never runs your rules.
- **Clients**: each one loads a document, shows it, and edits it.

The example for the whole tutorial is a Kanban board that never has more than 3 tasks in "doing".

```bash
npm install state-sync-log
npm install ws   # the WebSocket server of the example; any other will do
```

The examples use `await` at the top of a file, so they are ES modules: `"type": "module"` in
`package.json`, or files named `.mjs` / `.mts`.

## The shared code

```ts
// board.ts: imported by every client. The server does not need it.
import { failValidation } from "state-sync-log"

export type Task = { id: string; title: string; status: "todo" | "doing" | "done" }
export type Board = { tasks: Task[]; tags: string[]; settings: { theme: string } }

export const emptyBoard: Board = { tasks: [], tags: [], settings: { theme: "light" } }

// the rules: a function that throws if a state is not valid
export const validate = (board: Board) => {
  if (board.tasks.filter((task) => task.status === "doing").length > 3) {
    failValidation("at most 3 tasks in doing")
  }
  if (board.tasks.some((task) => task.title.trim() === "")) {
    failValidation("a task needs a title")
  }
}
```

Two things:

- **The state** is plain JSON: objects, arrays, strings, numbers, booleans and `null`. The root is
  an object or an array.
- **The rules** are one function that gets a state and throws if it is not valid.
  `failValidation("...")` is `throw new StateSyncLogError("validation", "...")`, and it is the
  only thing the rules need from the library. An edit that would leave the state invalid is
  refused. [Validation](./04-validation.md) shows how to name the rules and avoid checking the
  whole board on every edit.

## A server and a client

Three files: `board.ts` above, a server and a client. They are two programs on two machines,
and the only thing between them is a WebSocket.

### `server.ts`

```ts
import { StateSyncLogStore } from "state-sync-log"
import { StateSyncLogWebSocketServer } from "state-sync-log/websocket"
import { WebSocketServer } from "ws"

const store = new StateSyncLogStore()
await store.createDoc({
  docId: "board-1",
  initialState: { tasks: [], tags: [], settings: { theme: "light" } },
})

new WebSocketServer({ port: 8080 }).on("connection", (socket) => {
  // serves the documents this client asks for until the socket closes. Here anyone may edit:
  // a real server says who may do what with `access`, and pings the sockets to close the ones of
  // clients that are gone (see "The server")
  new StateSyncLogWebSocketServer({ socket, store })
})
```

Note what is missing: the server imports neither `Board` nor `validate`. The initial state is
the only time it touches your data, and it stores it as bytes.

For each document the socket asks for, `StateSyncLogWebSocketServer` takes a **connection** to it
from the store (`store.doc(docId).createConnection()`): the few calls a client may make on that
document (read, append, subscribe...). It answers the messages of the socket with it. The
connection object itself never leaves the server.

### `client.ts`

```ts
import { draft, isStateSyncLogError, StateSyncLogDoc, update } from "state-sync-log"
import { StateSyncLogWebSocketClient } from "state-sync-log/websocket"
import { type Board, validate } from "./board"

const socket = new StateSyncLogWebSocketClient({ url: "ws://localhost:8080" }) // reconnects by itself
const doc = await StateSyncLogDoc.load<Board>({
  connection: socket.createConnection("board-1"),
  validate,
})

render(doc.getState())
doc.subscribe((board) => render(board)) // my own edits at once, and everybody else's as they arrive

addButton.onclick = () => {
  try {
    update(() => {
      draft(doc).tasks.push({ id: crypto.randomUUID(), title: input.value, status: "todo" })
    })
  } catch (error) {
    // a blank title breaks the rules right here: nothing changed and nothing was sent
    if (isStateSyncLogError(error, "validation")) {
      alert(error.message) // "a task needs a title"
    } else {
      throw error
    }
  }
}
```

`render`, `addButton` and `input` stand for your UI: a function that draws a board, and two
elements of the page.

`socket.createConnection("board-1")` is the other end: an object with the same calls as the connection
on the server, which sends each one through the socket and returns the answer. No object
travels, only messages. `StateSyncLogDoc.load` needs nothing else from the server.

### What happens when Alice clicks

1. `update` applies the edit to Alice's state and checks the rules against what she sees. Her
   `subscribe` listener runs before `update` returns.
2. The transaction goes to the server, which gives it the next index of the log and pushes it to
   every socket that has `board-1` open.
3. Bob's document receives it, checks the rules again on his side, and his listener runs.

If Alice and Bob each move a task into the last free "doing" slot at the same moment, both see
their own edit at once. The server orders one before the other. The second one breaks the rule
on **every** client, including its author's, where it is undone
([The life of an edit](./05-life-of-an-edit.md)).

## Without a network

A connection is an interface, and a document does not care what is behind it. When the store is
in the **same program** as the document, there is nothing to send: `storeDoc.createConnection()` is used
as the connection directly. That is the case in tests and in demos.

A test with two users is one program that plays every part:

```ts
import { draft, StateSyncLogDoc, StateSyncLogStore, update } from "state-sync-log"
import { type Board, emptyBoard, validate } from "./board"

const store = new StateSyncLogStore() // in memory
const storeDoc = await store.createDoc<Board>({ initialState: emptyBoard })

// same program, so no socket: each "user" gets a connection straight from the store
const alice = await StateSyncLogDoc.load<Board>({
  connection: storeDoc.createConnection(),
  validate,
})
const bob = await StateSyncLogDoc.load<Board>({
  connection: storeDoc.createConnection(),
  validate,
})

update(() => {
  draft(alice).tasks.push({ id: "t1", title: "Write the docs", status: "doing" })
})

alice.getState().tasks.length // 1: Alice sees her edit at once
bob.getState().tasks.length // 0: it has not travelled yet

await alice.whenSynced() // the store has ordered everything Alice wrote
// a moment later, when the push arrives:
bob.getState().tasks[0].title // "Write the docs"

// a script that is done disposes of its documents: one that is left open keeps its timers,
// and Node waits for them
alice.dispose()
bob.dispose()
```

This is the quickest one to try: it runs as it is with nothing but Node, in a file next to
`board.ts` (`npx tsx demo.mts`).

Most examples in this tutorial are written this way, because they fit in one block. Everything
they show works the same with `socket.createConnection(docId)` as the connection.

## Keeping the data

The server above keeps its documents in memory: they are gone when it stops. Three changes make
it keep them. The storage is SQLite, through the `node:sqlite` that Node has built in (Node 22.5
or later), so there is nothing to install.

```ts
// server.ts
import { StateSyncLogStore } from "state-sync-log"
import { StateSyncLogSqliteStoreStorage } from "state-sync-log/sqlite"
import { StateSyncLogWebSocketServer } from "state-sync-log/websocket"
import { WebSocketServer } from "ws"
import { emptyBoard } from "./board"

// 1. a storage on disk
const storage = new StateSyncLogSqliteStoreStorage({ path: "boards.db" })
const store = new StateSyncLogStore({ storage })

// 2. the document is created once: on the next start it is there already, and createDoc
// would reject with "alreadyExists"
if (!(await store.doc("board-1").exists())) {
  await store.createDoc({ docId: "board-1", initialState: emptyBoard })
}

const server = new WebSocketServer({ port: 8080 }).on("connection", (socket) => {
  new StateSyncLogWebSocketServer({ socket, store })
})

// 3. a clean stop: the sockets, the timer of the store, and the database
process.on("SIGTERM", () => {
  for (const socket of server.clients) {
    socket.close()
  }
  server.close()
  store.dispose()
  storage.close()
})
```

On the client, a local persistence keeps the edits that were not sent yet, and a copy of the
document, across reloads and while offline:

```ts
import { StateSyncLogIndexedDbLocalPersistence } from "state-sync-log/indexeddb"

const doc = await StateSyncLogDoc.load<Board>({
  connection: socket.createConnection("board-1"),
  validate,
  persistence: new StateSyncLogIndexedDbLocalPersistence(),
})
```

Writes to the disk are not awaited by `update`. A program that ends by itself, like a script,
awaits `doc.whenPersisted()` first. More in [Offline, persistence and commits](./06-offline-and-commits.md)
and [The server](./07-server.md).

## Where to go from here

- The next pages, in order: [reading the state](./02-reading-state.md),
  [editing it](./03-editing.md), [the rules](./04-validation.md),
  [what happens to an edit](./05-life-of-an-edit.md) and
  [working offline](./06-offline-and-commits.md).
- A complete application with users, permissions, HTTP endpoints, IndexedDB and a bot:
  [apps/websocket-example](../apps/websocket-example).
- The server in depth: [The server](./07-server.md).
- With React: [React and Vite](./15-react.md).
