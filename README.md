<p align="center">
  <img src="https://raw.githubusercontent.com/xaviergonz/state-sync-log/master/banner.svg" width="640" alt="state-sync-log" />
</p>
<p align="center">
  <i>State synchronization log for collaborative applications. <b>Validate every change before it happens.</b></i>
</p>

<p align="center">
  <a aria-label="NPM version" href="https://www.npmjs.com/package/state-sync-log">
    <img src="https://img.shields.io/npm/v/state-sync-log.svg?style=for-the-badge&logo=npm&labelColor=333" />
  </a>
  <a aria-label="License" href="https://github.com/xaviergonz/state-sync-log/blob/master/LICENSE">
    <img src="https://img.shields.io/npm/l/state-sync-log.svg?style=for-the-badge&labelColor=333" />
  </a>
  <a aria-label="Types" href="https://github.com/xaviergonz/state-sync-log/blob/master/packages/state-sync-log/tsconfig.json">
    <img src="https://img.shields.io/npm/types/state-sync-log.svg?style=for-the-badge&logo=typescript&labelColor=333" />
  </a>
  <br />
  <a aria-label="CI" href="https://github.com/xaviergonz/state-sync-log/actions/workflows/main.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/xaviergonz/state-sync-log/main.yml?branch=master&label=CI&logo=github&style=for-the-badge&labelColor=333" />
  </a>
  <a aria-label="Codecov" href="https://codecov.io/gh/xaviergonz/state-sync-log">
    <img src="https://img.shields.io/codecov/c/github/xaviergonz/state-sync-log?token=6MLRFUBK8V&label=codecov&logo=codecov&style=for-the-badge&labelColor=333" />
  </a>
</p>


## The problem with merging everything

Tools like Yjs and Automerge are great for text because **they never reject a change**: they merge everything.

Business applications usually have rules, and "merge everything" breaks them. With a WIP limit of 3 tasks on a Kanban column, two users dragging a task in at the same time leave 4.

## What state-sync-log does

A server puts every transaction of a document in one order. Every client replays that order with the same rules, so **every client accepts and rejects exactly the same transactions**, including the ones written offline.

- 🛡️ **Validation is the point.** One deterministic function that checks a state and throws if it is not valid. If it throws, the transaction never happened, for anybody.
- 🏎️ **Optimistic.** A local change shows at once. If the log later rejects it, the state rolls back and you are told.
- ✈️ **Offline.** Edits wait in an outbox, survive a reload, and are sent when the network is back.
- 📦 **Plain JSON.** Your state is ordinary immutable objects and arrays (frozen: a stray write throws instead of corrupting the document).
- 🙈 **A server that knows nothing.** It orders opaque bytes and stores blobs. It never parses your data and never runs your rules, so it stays cheap: per transaction, one append and one fan-out.
- 💾 **Small.** Clients fold the log into a chunked snapshot; what the server keeps is close to the size of the JSON, and a commit uploads only the chunks that changed.

| | state-sync-log | CRDTs (Yjs, Automerge) |
| :--- | :---: | :---: |
| **Conflicts** | 🫸 Reject what breaks the rules | 🔀 Merge everything |
| **Data model** | Plain JSON | Special types |
| **Server** | Required, but data-blind | Optional |
| **Best for** | Business rules, forms, games, CRUD, structured editors | Text, drawing, notes |

**[Tutorial](https://github.com/xaviergonz/state-sync-log/blob/master/docs/README.md)**: the whole API step by step, with examples. How it works underneath: [algorithm.md](https://github.com/xaviergonz/state-sync-log/blob/master/algorithm.md).

## Contents

- [Installation](#installation)
- [Quick start](#quick-start)
- [Run it](#run-it)
- [Where to go next](#where-to-go-next)
- [Gotchas](#gotchas)

## Installation

```bash
npm install state-sync-log
```

| Entry | What is in it |
| --- | --- |
| `state-sync-log` | `StateSyncLogDoc` (client), `StateSyncLogStore` (server), ops and `createOps` |
| `state-sync-log/websocket` | `StateSyncLogWebSocketClient` (client: one socket that reconnects, for all its documents) and `StateSyncLogWebSocketServer` (server) |
| `state-sync-log/protocol` | The protocol the WebSocket transport speaks, for any binary message channel of your own |
| `state-sync-log/indexeddb` | Local persistence for the browser |
| `state-sync-log/undo` | An undo and redo manager for the edits of a client, that undoes by key and works offline |
| `state-sync-log/ephemeral` | What is shared but never saved, such as cursors or who is here, over the same connection |
| `state-sync-log/sqlite` | On SQLite (`node:sqlite`): a store storage, and local persistence for desktop apps and CLIs |

The quick start below also uses [`ws`](https://github.com/websockets/ws)
for the WebSocket server (`npm install ws`); any WebSocket server will do. The examples use
`await` at the top of a file, so they are ES modules (`"type": "module"` in `package.json`, or
`.mjs` / `.mts` files). `state-sync-log/sqlite` needs a Node that has `node:sqlite` (22.5 or
later).

Bindings, each its own package: [`react-state-sync-log`](https://github.com/xaviergonz/state-sync-log/blob/master/packages/react-state-sync-log),
[`mobx-state-sync-log`](https://github.com/xaviergonz/state-sync-log/blob/master/packages/mobx-state-sync-log),
[`mobx-keystone-state-sync-log`](https://github.com/xaviergonz/state-sync-log/blob/master/packages/mobx-keystone-state-sync-log).

## Quick start

An application has three parts: **shared code** (the type of the state and the rules), **a server** (it holds the documents and orders their transactions; it never reads your state and never runs your rules), and **clients** (each one loads a document, shows it, and edits it).

The example is a Kanban board that never has more than 3 tasks in "doing". The [tutorial](https://github.com/xaviergonz/state-sync-log/blob/master/docs/01-getting-started.md) starts from this same code.

### The shared code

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

The state is plain JSON. The rules are one function that gets a state and throws if it is not valid: `failValidation("...")` is `throw new StateSyncLogError("validation", "...")`. An edit that would leave the state invalid is refused.

### `server.ts`

```ts
import { StateSyncLogStore } from "state-sync-log"
import { StateSyncLogWebSocketServer } from "state-sync-log/websocket"
import { WebSocketServer } from "ws"

const store = new StateSyncLogStore() // in memory; docs/07-server.md has the storages that keep the data
await store.createDoc({
  docId: "board-1",
  initialState: { tasks: [], tags: [], settings: { theme: "light" } },
})

new WebSocketServer({ port: 8080 }).on("connection", (socket) => {
  // serves the documents this client asks for until the socket closes. Here anyone may edit:
  // a real server says who may do what with `access` (docs/07-server.md)
  new StateSyncLogWebSocketServer({ socket, store })
})
```

The server imports neither `Board` nor `validate`. The initial state is the only time it touches your data, and it stores it as bytes.

### `client.ts`

The same code for everybody: it runs once in Alice's browser and once in Bob's. `render`,
`addButton` and `input` stand for your UI.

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

### What happens when Alice clicks

1. `update` applies the edit to Alice's state and checks the rules against what she sees. Her `subscribe` listener runs before `update` returns.
2. The transaction goes to the server, which gives it the next index of the log and pushes it to every socket that has `board-1` open.
3. Bob's document receives it, checks the rules again on his side, and his listener runs.

If Alice and Bob each move a task into the last free "doing" slot at the same moment, both see their own edit at once. The server orders one before the other. The second one breaks the rule on **every** client, including its author's, where it is undone and reported (`subscribeTxRejected`).

### Without a network

A connection is an interface, and a document does not care what is behind it. When the store is in the same program as the document, `storeDoc.createConnection()` is used as the connection directly: in tests and in demos. A test with two users is one program that plays every part:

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

This one runs as it is, with nothing but Node: put it in a file next to `board.ts` and run it
(`npx tsx demo.mts`).

## Run it

The repository has this example grown into a shared todo list, with a real server, users,
permissions and IndexedDB persistence ([apps/websocket-example](https://github.com/xaviergonz/state-sync-log/blob/master/apps/websocket-example)):

```bash
pnpm install
pnpm example:server   # http://localhost:8080
pnpm example:dev      # the page
```

Open the page, then open the same URL, with its `#hash` (the id of the list), in a second
window: what one window does shows in the other.

The quick start keeps the documents in memory, so they are gone when the server stops. Keeping
them (SQLite, creating a document only once, closing cleanly, and local persistence on the
client) is the last step of [Getting started](https://github.com/xaviergonz/state-sync-log/blob/master/docs/01-getting-started.md#keeping-the-data).

## Where to go next

| To | Read |
| --- | --- |
| Edit: `update`, operations, lists by key, sets, sorting | [Editing](https://github.com/xaviergonz/state-sync-log/blob/master/docs/03-editing.md) |
| Write the rules, and run only the ones an edit touches | [Validation](https://github.com/xaviergonz/state-sync-log/blob/master/docs/04-validation.md) |
| Show what changed, the status, the edits that were rejected | [Reading the state](https://github.com/xaviergonz/state-sync-log/blob/master/docs/02-reading-state.md), [The life of an edit](https://github.com/xaviergonz/state-sync-log/blob/master/docs/05-life-of-an-edit.md) |
| Work offline, survive reloads, commit | [Offline, persistence and commits](https://github.com/xaviergonz/state-sync-log/blob/master/docs/06-offline-and-commits.md) |
| Run the server: permissions, storages, exporting, backups, deleting | [The server](https://github.com/xaviergonz/state-sync-log/blob/master/docs/07-server.md) |
| Set up the WebSocket: reconnection, refusing a client, long messages | [The WebSocket transport](https://github.com/xaviergonz/state-sync-log/blob/master/docs/08-websocket.md) |
| Change the rules or the shape of the state after release | [Versions and migrations](https://github.com/xaviergonz/state-sync-log/blob/master/docs/09-versions.md) |
| Handle every error and every reason a document stops | [Errors](https://github.com/xaviergonz/state-sync-log/blob/master/docs/10-errors.md) |
| Use another transport than WebSocket, or another storage than the ones provided | [Your own transport and storage](https://github.com/xaviergonz/state-sync-log/blob/master/docs/11-custom-transport-and-storage.md) |
| Undo and redo | [Undo and redo](https://github.com/xaviergonz/state-sync-log/blob/master/docs/12-undo.md) |
| Show cursors, who is here, "typing…" | [Ephemeral state](https://github.com/xaviergonz/state-sync-log/blob/master/docs/13-ephemeral-state.md) |
| Bind to MobX or mobx-keystone | [MobX and mobx-keystone](https://github.com/xaviergonz/state-sync-log/blob/master/docs/14-mobx.md) |
| Use it from React, with Vite | [React and Vite](https://github.com/xaviergonz/state-sync-log/blob/master/docs/15-react.md) |

## Gotchas

1. **Rules must be deterministic.** The same state must give the same answer on every client: no `Date.now()`, no randomness, no network.
2. **Every client must run the same rules.** Raise `version` when they change: a client with older code then stops with `"versionRequired"` instead of deciding by the old ones.
3. **A server is required**, and clients are trusted to commit honestly: the server cannot check a snapshot it does not understand. Whoever may edit may commit, so give connections that are not read-only only to clients you trust.
4. **Not for text typed by several people at once.** [`editText`](https://github.com/xaviergonz/state-sync-log/blob/master/docs/03-editing.md#editing-a-text) sends only what changed in a long text, but two people typing in one field reject each other. For collaborative text editing use a text CRDT.

## Contributing

See [CONTRIBUTING.md](https://github.com/xaviergonz/state-sync-log/blob/master/CONTRIBUTING.md).

## License

MIT. See [LICENSE](https://github.com/xaviergonz/state-sync-log/blob/master/LICENSE).
