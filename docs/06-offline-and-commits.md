# 6. Offline, persistence and commits

[Index](./README.md) · Previous: [The life of an edit](./05-life-of-an-edit.md) · Next: [The server](./07-server.md)

## Overview

Three separate things, often confused:

| | What it is | Where it lives | Who does it |
| --- | --- | --- | --- |
| **Outbox** | This client's edits that the log has not decided | Memory, and disk with `persistence` | The document |
| **Local persistence** | A copy of the document and the outbox on this device | The client's disk | The document, through an adapter you pass |
| **Commit** | Folding the log into a new snapshot on the server | The server's storage | Any client with permission, by itself |

Local persistence is about one device. A commit is about the server. Neither is needed for
edits to reach other users: that is the log.

## Working offline

Nothing to do. While the server cannot be reached, edits keep working and wait in the outbox:

```ts
doc.getStatus().connection // "offline"

update(() => {
  draft(doc).tags.push("offline edit")
})
doc.getState().tags // ["offline edit"]
doc.getStatus().pendingTxs // 1

// the network is back: the document notices by itself, catches up and sends the outbox
await doc.whenSynced()
doc.getStatus() // { connection: "live", pendingTxs: 0, ... }
```

When the outbox is sent, each edit is decided against the state the document has **by then**,
with everybody else's edits before it. Edits made by key ([Editing](./03-editing.md#positions-and-keys))
are the ones that survive a long time offline well.

An undo made offline is a transaction of the outbox too, sent once the log has decided the edit
it undoes
([Undo and redo](./12-undo.md#undoing-what-the-log-has-not-decided-yet)).

### `maxOutboxBytes: number`

A cap for the outbox, in bytes of edits waiting to be decided. When it is reached, `update` and
`emit` throw `"outboxFull"`. There is no limit by default.

```ts
const doc = await StateSyncLogDoc.load<Board>({
  connection,
  validate,
  maxOutboxBytes: 5 * 1024 * 1024,
})
```

## Surviving a reload

Without `persistence` everything is in memory: a reload loses the pending edits, and loading
needs the server.

### `persistence: StateSyncLogLocalPersistence`

```ts
import { StateSyncLogIndexedDbLocalPersistence } from "state-sync-log/indexeddb"

const load = () =>
  StateSyncLogDoc.load<Board>({
    connection: socket.createConnection("board-1"),
    validate,
    persistence: new StateSyncLogIndexedDbLocalPersistence(),
  })
```

With it:

```ts
const first = await load()
update(() => {
  draft(first).tags.push("online")
})
await first.whenSynced()

// the network goes down
update(() => {
  draft(first).tags.push("offline")
})
await first.whenPersisted()

// the user reloads the page, still offline
const second = await load() // resolves from the local copy, without the server
second.getState().tags // ["online", "offline"]
second.getStatus().pendingTxs // 1

// the network is back
await second.whenSynced() // the edit of the previous session has been sent
```

There is one case in which unsent work is not shown at once: a session left edits behind,
and another tab, which did not show them, saved a newer document to the local copy. The load
cannot tell whether that document already holds those edits, so it keeps them out of the state
until the first sync, and says how many there are in
[`getStatus().hiddenTxs`](./02-reading-state.md#hiddentxs-is-there-saved-work-that-is-not-shown-yet).

| Adapter | Entry | For |
| --- | --- | --- |
| `StateSyncLogIndexedDbLocalPersistence` | `state-sync-log/indexeddb` | Browsers. One database for every document |
| `StateSyncLogSqliteLocalPersistence({ path })` or `({ database })` | `state-sync-log/sqlite` | Desktop apps and CLIs. One SQLite file for every document. Uses `node:sqlite` |
| Your own | | [Your own transport and storage](./11-custom-transport-and-storage.md#local-persistence) |

#### `databaseName`: keeping local copies apart

```ts
new StateSyncLogIndexedDbLocalPersistence({ databaseName: `my-app:${serverUrl}:${userId}` })
```

The database is opened once, on the first use. If another tab holds it open with an older
layout and does not let go within 3 seconds, the open fails instead of waiting for that tab to
be closed. `load` does not reject for it: the document reports a `"persistence"` fault
([Errors](./10-errors.md)), loads from the server and goes on without a local copy.

One database (`"state-sync-log"` by default) holds every document, by its `docId`. IndexedDB is
already separate per origin, so apps on different origins never meet. Give a name when the same
`docId` can mean two things in one origin:

| Case | Without a name |
| --- | --- |
| Two apps served from the same origin | A document of one is loaded as a document of the other |
| One app against two servers (staging and production) | The local copy of one is taken for the other's |
| Several users on the same browser | Somebody's local copy and unsent edits are loaded for the next user |

`StateSyncLogSqliteLocalPersistence` is told apart by its `path` in the same way.

Both classes also have `clear(docId)`, which deletes the local copy of one document (on a log
out, say), and `close()`, which lets go of the database. They are on the classes only, not on
`StateSyncLogLocalPersistence`: the document never calls them, so keep the instance you made to
call them.

What to know:

- **Loading with a local copy does not wait for the server.** Right after `load` the status is
  `"catchingUp"`; it becomes `"live"` or `"offline"` a moment later.
- **Loading offline with no local copy fails** with `"unavailable"`.
- **The local copy is the last head the server had and the entries after it.** Opening it
  replays those entries, as loading from the server does: a document that is committed now and
  then ([below](#commits)) opens fast, online or not.
- **Writes are deferred.** `update` returns before the edit is on disk. A page that is closed in
  the next few milliseconds can lose that edit.
- **Two tabs are two sessions**, each with its own outbox. The outbox a closed tab left behind
  is sent by the next session that loads the document, unless that one has `readOnly: true`,
  or runs an older version of the code than the tab that wrote it (a tab not reloaded since a
  deploy): it leaves them where they are, for a session that can send them.
- **A disk that fails does not stop the document.** It goes on in memory, `subscribeFault` gets
  `{ kind: "persistence", error }`, and it retries.

### `doc.whenPersisted(): Promise<boolean>`

Resolves when nothing the document asked of the local persistence is left to do: what it
writes, and what it deletes when the document is deleted or its history replaced. With
`true`, every edit and everything read so far is on disk. With `false`, a write of those
failed: `subscribeFault` got `{ kind: "persistence", error }`, and the write is tried again
later (a later call says how that went). It does not say whether the deletion of the copy of
a deleted document, or of a replaced history, failed: only the fault does, and the next
`load` deletes it again. Without `persistence` it resolves at once, with `true`.

```ts
update(() => {
  draft(doc).tags.push("important")
})
if (await doc.whenPersisted()) {
  // now a reload, even offline, keeps it
} else {
  // the disk failed: the edit is in memory only, until a retry gets it in
}
```

## Being offline for too long

The server remembers every session that wrote to a document: one small row, with the number
of its last edit in the log. It is how an edit sent twice gets in once. A session that stops
writing is remembered for a **window** (90 days by default, `offlineWindowMs` of
[the store](./07-server.md#new-statesynclogstoreoptions)), and forgotten at the first commit
after that.

Once the server has forgotten somebody, it can no longer tell whether it has an edit made
before that by a session it does not know. Such an edit **expired**: it is not sent, and it is
handed to `beforeDiscardLocalChanges`.

```
March 1    Alice has read everything. She goes offline and makes an edit, the first one of
           her session. It stays unsent.
March 2    Bob writes, and never again.
June 10    Carol writes and a commit runs. Bob last wrote 100 days ago: the server forgets
           his session.
June 11    Alice reconnects. The server knows nothing of her session, and has forgotten one
           that wrote after what she had seen. Her edit is not sent:
           beforeDiscardLocalChanges({ reason: "expired", optimisticState, transactions, ... })
           Her session goes on, and what she edits from now on gets in.
```

The same, with one difference:

```
March 1    Alice goes offline and makes two edits.
April 20   She is online for a moment: the first edit gets in, the connection drops before
           the second. The server now remembers her session.
June 10    A commit forgets Bob, as before. Alice wrote 51 days ago: she is remembered.
June 11    Alice reconnects. The server knows her first edit is in and the second is not:
           the second is sent and applied.
```

- An edit expires only when all of this is true: its session has nothing in the log that the
  server remembers, somebody wrote after what its author had seen, and that somebody was then
  forgotten. An idle document expires nothing, and neither does one whose writers keep writing.
- The times are the server's; no client clock takes part.
- A client finds out on reconnecting, and nothing that expired reaches the log.

A store whose `offlineWindowMs` is `Infinity` never forgets a session, so no unsent edit ever
expires: in the first example Bob is still remembered in June, and Alice's edit gets in. The
cost is that the server keeps one row forever for every session that ever wrote (about 57
bytes each in SQLite; a session is a tab, so they add up with every reload), and the store
grows with past sessions. It is not the default.

When it throws away local work the document tells the application:

### `beforeDiscardLocalChanges: (info) => void | undefined`

```ts
const doc = await StateSyncLogDoc.load<Board>({
  connection,
  validate,
  persistence,
  beforeDiscardLocalChanges: ({ optimisticState }) => {
    // the last chance to keep what the user did
    if (optimisticState !== null) {
      // kept at once, so that a tab closed now does not lose it
      localStorage.setItem("board-recovered", JSON.stringify(optimisticState))
      // and then whatever takes time
      void saveAsFile(`board (recovered copy).json`, optimisticState)
    }
  },
})
```

```ts
type StateSyncLogDiscardInfo<State> = {
  reason:
    | "expired"
    | "documentDeleted"
    | "readOnly"
    | "historyReplaced"
    | "outdatedVersion"
    | "outOfSequence"
    | "tooLarge"
  // what the user was looking at when these edits were last shown, with the pending edits.
  // null when there was no state to show them on (see the table)
  optimisticState: State | null
  // the document now, without them. null if it was deleted, or if this code cannot read it
  syncedState: State | null
  // each discarded transaction, in order: the id it had in its handle (`tx.id`), and its
  // operations, to show or to keep, not to emit again as they are
  transactions: readonly { readonly id: StateSyncLogTxId; readonly ops: readonly StateSyncLogOp[] }[]
}
```

| `reason` | What happened |
| --- | --- |
| `"expired"` | The server no longer remembers enough to take them: this client was offline for longer than the window, and the session of somebody who wrote meanwhile was forgotten ([above](#being-offline-for-too-long)). When the client caught up by reading a newer committed state, the server cannot say whether that state already holds these edits, so they are not shown on top of it: `optimisticState` is the view the user had before, with the edits once, and comparing it with `syncedState` shows what is missing now. Edits an earlier session left that this one never showed ([`hiddenTxs`](./02-reading-state.md#hiddentxs-is-there-saved-work-that-is-not-shown-yet)) are not in `optimisticState`: they are in `transactions` only |
| `"documentDeleted"` | The document was deleted on the server. `transactions` also has the edits that other sessions of this device left unsent in the local persistence, which is then cleared. When it is found out while loading, `load` rejects with `"notFound"` once the hook has returned, and `optimisticState` is `null` |
| `"readOnly"` | The server stopped accepting what this client writes. Reported once the log has been read, so `transactions` has only the edits that did not get in before |
| `"historyReplaced"` | The server, or this document alone, was restored from a backup ([The server](./07-server.md#restoring-a-backup)), or the document was deleted and another one created under its id. `transactions` has the edits not known to be in the restored document (or the new one), of this session and the ones other sessions of this device left in the local persistence: they are not sent to the restored document. The document that had them has stopped, and is loaded again to go on ([The server](./07-server.md#restoring-a-backup)). `optimisticState` is what the user was seeing before, or `null` for a session that only found those edits on disk; `syncedState` is `null` in the document that stopped, and the restored document in a session that only found those edits on disk. One that was sent and whose answer never came may be in the backup all the same, so look at the document loaded again before making it again. Two tabs open on the same document may each hand over the same edit, and so may the next session when this one ended before the records were deleted: the `id` tells that apart from two edits that do the same |
| `"outOfSequence"` | An edit made before these ones, by the same session, is neither in the document nor on this device (its record was lost, or another session that had taken it over had to drop it). The server takes the edits of a session in order, so these would never get in |
| `"tooLarge"` | An edit made offline is bigger than the server accepts now: its [`maxEntryBytes`](./07-server.md) was lowered since. `transactions` has that edit and the ones the same session made after it, which the server does not take without it; the ones made before it are sent |
| `"outdatedVersion"` | Edits an earlier session left unsent were written for a shape of the state that a migration of this code has changed ([Versions and migrations](./09-versions.md#what-happens-to-the-edits-of-the-old-clients)). `optimisticState` does not have them: they cannot be applied to the new shape |

It is called synchronously, at the moment the edits are dropped, and the document waits for
nothing: it goes on reading and sending while the hook does its work. When it is called the
edits are already out of the document: `getState()` does not show them, `tx.decision` and `tx.whenDecided()` say
`{ kind: "rejected", reason: "discarded" }` for each, and `optimisticState` is the state that
had them. An edit made from inside the hook is an ordinary one, on the state without them
(not for `"documentDeleted"`: there is no document to edit):

```ts
beforeDiscardLocalChanges: ({ reason, optimisticState }) => {
  if (reason !== "documentDeleted" && optimisticState !== null) {
    update(() => {
      const board = draft(doc)
      // made again, as an edit of now: the tasks the user had that the board no longer has
      for (const task of optimisticState.tasks) {
        if (!board.tasks.some((other) => other.id === task.id)) {
          board.tasks.push(task)
        }
      }
    })
  }
}
```

The records of those edits are deleted from the local persistence whatever the hook does, and
nothing waits for it: it returns nothing, and this call is the one chance to keep them. A hook
that needs time (a download, a request, a question to the user) keeps what it was given
somewhere synchronous first, as the first example does with `localStorage`, because the next
session will not be told again.

| | |
| --- | --- |
| `whenSynced()` and `load()` | Resolve after the hook has been called |
| An edit made in the hook | Is in the outbox before the document is live again |
| An edit made later, from something the hook started | An edit like any other |
| The edits that were not dropped | Are sent without waiting for anything the hook started |
| The hook throws | The records are deleted all the same, and the error is thrown for the page to report |
| The hook calls `dispose()` | The records are deleted all the same, and the document goes no further |

## Commits

The server keeps a snapshot (the **head**) and the entries of the log after it. A **commit**
replaces the head with a snapshot that covers more of the log, and the server drops the entries
it covers. Clients do it, and not the server: building the snapshot means running the rules
and holding the state, and the server is kept from both on purpose. It stores bytes and orders
them, so it needs no code of the application and little memory or CPU per document.

By default nothing has to be done: a client that is up to date commits by itself.

### `autoCommit: StateSyncLogAutoCommit | false`

```ts
const doc = await StateSyncLogDoc.load<Board>({
  connection,
  validate,
  autoCommit: {
    maxEntries: 500, // commit when this many entries are uncommitted
    maxBytes: 512 * 1024, // or this many bytes
    idleMs: 120_000, // or after this long with no new entries
  },
})
```

Those are the defaults. `autoCommit: false` makes this client commit only when the application
asks. The one commit it still makes by itself is the one that upgrades a document to its
version ([Versions and migrations](./09-versions.md)).

#### Which client commits

Clients do not talk to each other about it. Every client that is up to date, online and may
edit sees the same log, so the trigger fires in all of them at about the same moment, and each
one decides by itself:

| This client | What it does |
| --- | --- |
| Wrote the last entry the commit covers | Commits at once |
| Did not | Waits a random time (5 to 30 seconds), and commits only if nobody has by then |

```
Alice writes entry 500        -> Alice commits at once
                                 Bob and Carol wait, find it done, do nothing

Alice writes entry 500        -> nobody commits at once
and closes the tab               Bob waits 8 s and commits
                                 Carol waits 21 s, finds it done
```

- So the work falls on whoever is editing, not on a client that only has the document open.
- If two clients commit at the same time anyway, the server takes the first and refuses the
  second, which does no harm: both snapshots come from the same log.

#### Commits asked for while one is in course

A client makes one commit at a time. Ten calls to `doc.commit()` while one is in course make
one more commit, not ten: the first call that gets its turn takes everything the log has by
then, and the others find their part covered. Every call resolves when what it asked for is
committed.

### `doc.commit(options?: { force?: boolean }): Promise<void>`

Resolves when there is a head that covers everything emitted up to the call, whoever registers
it: it waits for those edits to be decided first, so a `whenSynced()` before it is not needed.
Called offline or while the document is catching up, it also covers what the document had read
by the time it was up to date.

```ts
update(() => {
  draft(doc).tags.push("a")
})
await doc.whenSynced()
doc.getStatus().uncommittedEntries // 1

await doc.commit()
doc.getStatus().uncommittedEntries // 0
```

`force: true` commits now, without waiting for a turn: it commits what is already decided,
and edits still pending are not waited for.

| It rejects with `error.code` | When |
| --- | --- |
| `"unauthorized"` | This client is read-only |
| `"unavailable"` | `force: true` while offline: "now" is not possible |
| `"stopped"` | The document is stopped or disposed |

Without `force`, a commit asked while offline waits for the connection, like `whenSynced`.

#### Committing when the user leaves

Most applications do not need it: the edits are in the log of the server already, and whoever
opens the document next applies them. A commit each time a tab is hidden uploads chunks that the
next commit may replace. It is worth it in two cases:

- Something on the server reads the document with
  [`readCommittedState`](./07-server.md#reading-a-document-on-the-server), which sees only what
  is committed.
- `validate` is slow, so the edits after the last commit take long to apply when the document
  is opened. A shorter `idleMs` helps too.

```ts
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    // it rejects while offline: the edits stay where they are, and a later commit takes them
    doc.commit({ force: true }).catch(() => {})
  }
})
```

### What a commit is and is not

| Question | Answer |
| --- | --- |
| Is it needed for other users to see an edit? | No. They get it from the log |
| Is it needed for an edit to be safe on the server? | No. It is safe once it is in the log (`whenSynced`) |
| What is it for? | Fast loading (a snapshot instead of a long replay), a small server, and an up-to-date `readCommittedState()` for the server ([The server](./07-server.md#reading-a-document-on-the-server)) |
| What does it upload? | Only the chunks of the state that changed since the last one |
| Who checks it? | Nobody. The server cannot: every client that may edit is trusted to commit honestly |
