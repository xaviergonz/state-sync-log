# state-sync-log tutorial

A walk through the whole API, with a Kanban board as the running example. The examples of these
pages are mirrored in [tutorial.test.ts](../packages/state-sync-log/test/tutorial.test.ts).

Where to start:

- **Pages 1 to 6, in order**, are what every application uses: a document, reading it, editing
  it, the rules, what happens to an edit, and working offline.
- **Page 7** is for whoever runs the server, and **page 8** has the options of the WebSocket
  between the clients and it. **Page 9** is for the first release that changes the rules or the
  shape of the state, and **page 10** is the reference of every error.
- **Page 11** is for a transport or a storage of your own: most applications never need it.
- **Pages 12 to 15** are optional parts: undo, MobX, React, and what is shared but never saved
  (cursors, who is here).

| Page | What it covers |
| --- | --- |
| [1. Getting started](./01-getting-started.md) | Rules, a server and a client, over a WebSocket and in one process; keeping the data |
| [2. Reading the state](./02-reading-state.md) | `load`, `getState`, `subscribe` and what changed, `reaction`, `computed`, `lens`, the status |
| [3. Editing](./03-editing.md) | `update`, `check`, `emit` and operations, `reconcile`, objects by id and `orderedMap`, lists by key (`keyedList`), sets, sorting, `expectUnchanged`, counters, texts (`editText`) |
| [4. Validation](./04-validation.md) | `validate`, `failValidation`, rules that run only for what changed (`memoValidation`) |
| [5. The life of an edit](./05-life-of-an-edit.md) | Optimistic, ordered, decided: `tx.whenDecided()`, rejections, `whenSynced` |
| [6. Offline, persistence and commits](./06-offline-and-commits.md) | The outbox, reloads, local persistence, local work that is discarded, `commit` |
| [7. The server](./07-server.md) | `StateSyncLogStore`, permissions, reading a document on the server, restoring a backup, deleting, storages, limits |
| [8. The WebSocket transport](./08-websocket.md) | The WebSocket client and server: reconnection, the heartbeat, refusing a client, long messages, the version of the protocol |
| [9. Versions and migrations](./09-versions.md) | Releasing new rules (`version`) and a new shape of the state (`migrations`) |
| [10. Errors](./10-errors.md) | Every error code, fault and reason a document stops; `loader` |
| [11. Your own transport and storage](./11-custom-transport-and-storage.md) | Any message channel, the connection contract, `StateSyncLogStoreStorage` and `StateSyncLogLocalPersistence` |
| [12. Undo and redo](./12-undo.md) | `createUndoManager`: steps, groups, skipping, undoing offline, with mobx-keystone |
| [13. Ephemeral state](./13-ephemeral-state.md) | `ephemeralState`: cursors, who is here, "typing…", shown to the others and never saved |
| [14. MobX and mobx-keystone](./14-mobx.md) | The observable mirror, the model tree binding, `applyTx` |
| [15. React and Vite](./15-react.md) | The hooks, values that track what they read, the ephemeral state, hot reload |

How the algorithm works underneath is in [algorithm.md](../algorithm.md).

## The pieces and their boundaries

```
 ┌────────────────────────── client (browser, app, CLI) ──────────────────────────────┐
 │                                                                                    │
 │   your UI ──reads/edits──▶ StateSyncLogDoc<Board> ◀── validate (your rules)        │
 │                              │              │                                      │
 │                              │              └──▶ StateSyncLogLocalPersistence      │
 │                              ▼                   (optional: IndexedDB, SQLite)     │
 │                    StateSyncLogConnection                                          │
 │                    (one document, 8 functions, opaque bytes)                       │
 └──────────────────────────────┼─────────────────────────────────────────────────────┘
                                │  transport: WebSocket, any channel, or a function call
 ┌──────────────────────────────┼──────────────────── server ─────────────────────────┐
 │                              ▼                                                     │
 │   your server code ──▶ storeDoc.createConnection({ readOnly })                     │
 │   (who is this? may they     │                                                     │
 │    read / write?)            ▼                                                     │
 │                        StateSyncLogStore ──▶ StateSyncLogStoreStorage              │
 │                        (orders bytes)        (memory, SQLite)                      │
 └────────────────────────────────────────────────────────────────────────────────────┘
```

There are six pieces. Each one knows as little as possible:

| Piece | Side | Knows your state type | Runs your rules | Knows about users | Knows about the network |
| --- | --- | :---: | :---: | :---: | :---: |
| `StateSyncLogDoc` | Client | Yes | Yes | No (it learns "read only" from the connection) | No |
| `StateSyncLogLocalPersistence` | Client | No, bytes | No | No | No |
| `StateSyncLogConnection` | Between | No, bytes | No | No | It is the network |
| Your server code | Server | Not needed | No | **Yes, only here** | Yes |
| `StateSyncLogStore` / `StateSyncLogStoreDoc` | Server | No, bytes | **Never** | No (it applies the permissions it is given) | No |
| `StateSyncLogStoreStorage` | Server | No, bytes | No | No | No |

### What you write and what the library does

| | The library | You |
| --- | --- | --- |
| Order of transactions | The store gives each one an index | |
| Accept or reject | Every client replays the log with your rules and reaches the same answer | Write the rules, deterministic |
| Optimistic UI and rollback | `getState()` shows your pending edits; a rejected one is undone | Show a message if you want (`subscribeTxRejected`, `tx.whenDecided()`) |
| Offline | Outbox, retries, reconnection, catching up | Pass a `persistence` if edits must survive a reload |
| Compaction | Clients fold the log into a snapshot (commit) by themselves | Nothing, or `doc.commit()` when you want one now |
| Transport | A WebSocket transport, and the protocol it speaks for any binary channel of your own | Open the socket on the server; or implement 8 functions for something else |
| Permissions | `storeDoc.createConnection({ readOnly })` enforces them | Decide them, per user and document |
| Creating and deleting documents | `store.createDoc`, `storeDoc.delete` | Decide who may, and expose it (for example an HTTP endpoint) |

### Who trusts whom

- **Transactions are never trusted.** Every client validates every transaction of the log,
  whoever wrote it. A client with modified code cannot make the others accept an invalid edit.
- **The server trusts nobody with contents, because it never looks at them.** What it enforces
  is what it can: the order, the size limit of an entry (`maxEntryBytes`), and whether a
  connection is read-only.
- **Commits are trusted.** A commit replaces the snapshot, and the server cannot check a
  snapshot it does not understand. Whoever may edit may commit, so give connections that are not read-only only to clients you trust
  ([The server](./07-server.md#giving-clients-access)).

### Three rules of the API

- **Synchronous unless there is I/O.** Reading the state, editing and being notified are
  synchronous. Only what waits for the network or the disk returns a promise: `load`, `commit`,
  `whenSynced`, `tx.whenDecided()`, `whenPersisted`, and the methods of the store.
- **One error type.** What a correct program can meet (a rule that rejects, a server that cannot
  be reached) is a `StateSyncLogError` with a `code` ([Errors](./10-errors.md)). There are no
  subclasses. A misuse by the calling code throws a `TypeError` instead. Where this tutorial
  says "throws `"readOnly"`" or "rejects with `"notFound"`", it means a `StateSyncLogError`
  whose `code` is that string, tested with `isStateSyncLogError(error, "readOnly")`.
- **One object per document.** `StateSyncLogDoc` on the client, `StateSyncLogStoreDoc` on the server.
  The rest are options and adapters.

### Package entries

| Entry | What is in it | Side |
| --- | --- | --- |
| `state-sync-log` | `StateSyncLogDoc`, `StateSyncLogStore`, operations, validation helpers, errors | Both |
| `state-sync-log/websocket` | `StateSyncLogWebSocketClient`, `StateSyncLogWebSocketServer` | Both |
| `state-sync-log/protocol` | `StateSyncLogProtocolClient`, `StateSyncLogProtocolServer` | Both |
| `state-sync-log/indexeddb` | `StateSyncLogIndexedDbLocalPersistence` | Browser |
| `state-sync-log/undo` | `createUndoManager`, `withoutUndo` | Client |
| `state-sync-log/ephemeral` | `ephemeralState` | Client |
| `state-sync-log/sqlite` | `StateSyncLogSqliteStoreStorage`, `StateSyncLogSqliteLocalPersistence` | Node: servers, and clients |
| `mobx-state-sync-log` | `createStateSyncLogObservable` | Client |
| `mobx-keystone-state-sync-log` | `stateSyncLogMobxKeystoneLoader` | Client |
| `react-state-sync-log` | `useStateSyncLogDoc`, `useStateSyncLogState`, `useStateSyncLogStatus` | Client |
