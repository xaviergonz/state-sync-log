# 2. Reading the state

[Index](./README.md) · Previous: [Getting started](./01-getting-started.md) · Next: [Editing](./03-editing.md)

## Overview

A `StateSyncLogDoc` holds two states:

- The **synced** state: the result of every transaction the log has decided so far. Every
  client that is up to date has the same one.
- The **optimistic** state: the synced state plus this client's own edits that the log has not
  decided yet. This is what a UI shows.

Both are immutable, frozen, plain JSON.

## Loading a document

### `StateSyncLogDoc.load<State>(options): Promise<StateSyncLogDoc<State>>`

The way to get a document. It resolves as soon as there is a state to show.

```ts
const doc = await StateSyncLogDoc.load<Board>({
  connection, // which document, and how to reach it
  validate, // the rules
})
```

Every error of the library is one class, `StateSyncLogError`, told apart by its `code`
([Errors](./10-errors.md)). `load` rejects with one of these:

```ts
try {
  const doc = await StateSyncLogDoc.load<Board>({ connection, validate })
} catch (error) {
  if (isStateSyncLogError(error, "notFound")) {
    showNotFoundPage()
  } else if (isStateSyncLogError(error, "unauthorized")) {
    showLogin()
  } else {
    throw error // see the table, or one of your own rules or migrations
  }
}
```

| `error.code` | When |
| --- | --- |
| `"notFound"` | The document does not exist |
| `"unauthorized"` | The server refuses this client |
| `"unavailable"` | There is no local copy ([Offline](./06-offline-and-commits.md)), and the server does not answer or has no room for another document of this client ([Fixed limits](./07-server.md#fixed-limits)) |
| `"tooLarge"` | The id of the document is over 1024 characters, on a connection over a channel ([Fixed limits](./07-server.md#fixed-limits)) |
| `"versionRequired"` | The document requires a newer version than the one of this code (`error.requiredVersion`), or the server a newer version of the library (no `requiredVersion`): reload the application ([Versions and migrations](./09-versions.md)) |
| `"stopped"` | It was disposed of while it loaded, or the document was replaced by another one meanwhile (a backup was restored, or it was created again under its id): in the second case, load again |

What `validate`, `applyTx` or a migration throws while the document loads rejects `load` as it is.

`load` is the boundary between "no document" and "a document that works": after it resolves,
every read and edit is synchronous and never waits for the network.

### `StateSyncLogDoc.loader<State>(options): StateSyncLogDocLoader<State>`

The same load in two steps, for whoever needs to hear what happens during it. It returns at
once what loads the document: it can be subscribed to, asked for its status, disposed of and
told to `load()`, and nothing else. It has no `getState` and no `update` to call too early, and
it asks nothing of the connection or of the disk until `load()` is called.

```ts
const loader = StateSyncLogDoc.loader<Board>({ connection, validate })
loader.subscribeFault((fault) => report(fault))
const doc = await loader.load() // rejects as `StateSyncLogDoc.load` does
```

`StateSyncLogDoc.load(options)` is `StateSyncLogDoc.loader(options).load()`. See
[Errors](./10-errors.md#loader-subscribing-before-the-document-loads) for what there is to hear,
and for how a listener subscribed there reaches the document once it has loaded.

### `doc.dispose(): void`

Stops the document: no more notifications, no more calls to the connection. It does not commit
and does not close the transport (the WebSocket belongs to whoever opened it).

A loader has it too (`loader.dispose()`): a load in course ends there, and `load()` rejects
with `"stopped"`.

## Getting the state

### `doc.getState(): State`

The optimistic state.

```ts
update(() => {
  draft(doc).tasks[0].title = "renamed"
})
doc.getState().tasks[0].title // "renamed", at once
```

### `doc.getSyncedState(): State`

The state without this client's pending edits.

```ts
update(() => {
  draft(doc).tasks[0].title = "renamed"
})
doc.getSyncedState().tasks[0].title // still the old title
doc.getStatus().pendingTxs // 1

await doc.whenSynced()
doc.getSyncedState().tasks[0].title // "renamed"
doc.getStatus().pendingTxs // 0
```

Use it for what must not act on an edit that may still be rejected (sending an email, charging a
card). For rendering, use `getState`.

### The state is immutable and frozen

Every transaction produces a new root. What it did not touch keeps its identity:

```ts
const before = doc.getState()
update(() => {
  draft(doc).tasks[0].title = "renamed"
})
const after = doc.getState()

after === before // false
after.tasks[0] === before.tasks[0] // false: this task changed
after.tasks[1] === before.tasks[1] // true
after.settings === before.settings // true
```

So `React.memo`, memoized selectors and `===` checks work as they do with any immutable store.

Writing to the state throws instead of corrupting the document:

```ts
doc.getState().tasks[0].title = "x" // TypeError
doc.getState().tasks.push(task) // TypeError
```

To have those writes caught by the compiler instead, type the document with
`StateSyncLogImmutable`, which makes every property and array readonly all the way down. It is
opt-in; recipes still get a draft that can be written:

```ts
import { draft, type StateSyncLogImmutable, update } from "state-sync-log"

const doc = await StateSyncLogDoc.load<StateSyncLogImmutable<Board>>({ connection })
doc.getState().tasks[0].title = "x" // type error
update(() => {
  draft(doc).tasks[0].title = "x" // fine
})
```

Freezing a list costs about 15 ns per item each time a transaction changes that list. With lists
of many thousands of items, `freezeState: false` in `load` turns it off.

## Reacting to changes

### `doc.subscribe(listener: (state, change) => void): () => void`

The listener is called synchronously, once per local edit and once per batch received from the
server. It returns the function that unsubscribes.

```ts
const unsubscribe = doc.subscribe((state, change) => {
  render(state)
})
```

The second argument says what happened. It is a `StateSyncLogChange`, told apart by `source`:

```ts
doc.subscribe((state, change) => {
  if (change.source === "local") {
    // an edit of this client
    change.txId // the id of its tx, the one `update` or `emit` returned
    change.getAppliedOps() // what takes the previous state to this one: never null here
  } else {
    // something arrived from the log
    change.rebased // true if pending edits of mine had to be undone and applied again
    change.getAppliedOps() // what takes the previous state to this one, or null if it jumped
  }
})
```

A local change always has its `txId`, `rebased: false` and its ops.

#### `change.getAppliedOps(): readonly StateSyncLogResolvedOp[] | null`

The operations that turn the previous optimistic state into the new one.

They are **not** the operations the author wrote. What an author writes can say "at the end of
the list" or "the task with id t7" ([Editing](./03-editing.md)); what a listener gets is what
that meant on this state, with plain positions. So a listener only ever handles three kinds:
`set`, `delete` and `splice` with a numeric index. A `splice` also says what it took out
(`removed`): a `move` is a splice that takes the item out and one that puts that very value back. An
edit of a text ([`editText`](./03-editing.md#editing-a-text)) is a `set` of the whole new text.

```ts
// tags is ["bug", "ui"]
update(() => {
  const board = draft(alice)
  board.tasks[0].status = "done"
  board.tags.push("urgent")
})

// what Alice wrote, and what travels in the log:
[
  { kind: "set", path: ["tasks", 0], key: "status", value: "done" },
  { kind: "splice", path: ["tags"], index: "end", deleteCount: 0, inserts: ["urgent"] },
]

// what Alice's listener gets in change.getAppliedOps(): "end" was position 2
[
  { kind: "set", path: ["tasks", 0], key: "status", value: "done" },
  { kind: "splice", path: ["tags"], index: 2, deleteCount: 0, inserts: ["urgent"], removed: [] },
]
```

It makes it cheap to keep something else in step with the document (a database in memory, a
canvas, signals): apply only what changed. It is computed only if it is called.

It returns `null` when the state jumped and there is no sequence of operations: after loading
from a newer snapshot, after discarding local work, or after a version change. Then use the whole
`state`.

```ts
doc.subscribe((state, change) => {
  const ops = change.getAppliedOps()
  if (ops === null) {
    mirror.replaceAll(state)
  } else {
    for (const op of ops) mirror.apply(op)
  }
})
```

For MobX this is [already done](./14-mobx.md).

#### When the listener is not called

When the log confirms an edit of this client and nothing else arrived in between, the state does
not change, so there is no call:

```ts
let calls = 0
doc.subscribe(() => calls++)

update(() => {
  draft(doc).tags.push("urgent")
}) // calls === 1
await doc.whenSynced() // still 1
```

#### Editing from inside a listener

Allowed. The edit is applied at once (`getState()` already returns the new state) and its
notification goes out when the one in progress ends.

### `reaction(doc, select, effect, options?): () => void`

`subscribe` tells of every change. A reaction tells only when one value made from the state is
another one, as a reaction of MobX does:

```ts
import { reaction } from "state-sync-log"

const stop = reaction(
  doc,
  (board) => board.tasks.filter((task) => task.status !== "done").length,
  (left, previous) => {
    badge.textContent = String(left)
  },
  { fireImmediately: true }
)
```

Nothing is declared: `select` gets a read-only view of the state that notes what is read.
After an edit that changed nothing of what was read (a title, here) `select` does not run at
all, and after one that did, `effect` is called only if the value is another one.

| Option | What it does |
| --- | --- |
| `fireImmediately` | Calls `effect` at once too, with the value as it is and `undefined` as the previous one |
| `equals(a, b)` | When two values count as the same one. `Object.is` if not given. For a `select` that makes a list or an object each time it runs |

Like `subscribe`, it is synchronous, hears local and remote changes alike, and returns the
function that stops it.

With a list of documents in place of one, `select` gets one state each, and each document is
followed for what was read of it:

```ts
reaction(
  [boardDoc, usersDoc],
  (board, users) => board.tasks.map((task) => users.byId[task.owner]?.name),
  (names) => showOwners(names)
)
```

Each document tells of its changes by itself, so an `effect` over two documents is called once
for a change of each: there is no transaction across documents.

With no sources, `reaction(get, effect, options?)` follows the
[computed values](#computeddoc-fn-options---value) that `get` calls:

```ts
const openCount = computed(doc, (board) => board.tasks.filter((task) => task.status !== "done").length)

reaction(openCount, (count) => showBadge(count)) // or () => openCount() * 2
```

### `computed(doc, fn, options?): () => value`

A value made from the state, as a computed of MobX: the function it gives runs `fn` again only
when something `fn` read is different, and gives the value of before otherwise, the same
object.

```ts
import { computed, draft, update } from "state-sync-log"

const openTasks = computed(doc, (board) =>
  board.tasks.filter((task) => task.status !== "done").map((task) => task.id)
)

const first = openTasks()
update(() => {
  draft(doc).tasks[0].title = "Write the docs" // not read by it
})
openTasks() === first // true, and `fn` did not run
```

As a reaction, it takes a list of documents too: `computed([boardDoc, usersDoc], (board, users) => ...)`.

A computed value used inside another one, or inside a reaction, is one more thing they depend
on, by its value: they run again only when that value is another one.

```ts
const openCount = computed(doc, (board) => board.tasks.filter((task) => task.status !== "done").length)
const title = computed(doc, (board) => `${board.settings.theme} · ${openCount()} open`)

update(() => {
  draft(doc).tasks[0].status = "doing" // was "todo": openCount runs, gives the same, title does not run
})
```

One made of computed values alone has no document of its own, and takes `fn` alone:
`computed(() => openCount() * 2, options?)`.

- **It gives plain values.** An object of the state that it returns is the object itself
  (`===` to what `getState()` gives), also inside the arrays and plain objects `fn` made.
- **An object of the state it returns counts as read whole.** `(board) => board.tasks[0]`
  gives another value when anything in that task changes.
- **It follows the states it is given, and the computed values it uses.** Nothing else `fn`
  uses: not an object of the state kept from before, nor `getSyncedState()`, nor a variable.
- **`check(...)` inside it counts as reading the whole state** of the document it asks about, so
  `computed(doc, () => check(edit) === null)` is asked again after every change.
- **`equals(a, b)`** keeps the value of before when a run gives one equal to it.
- **It is lazy and holds on to nothing but its last run**: it runs when it is called, and there
  is nothing to dispose of.

A list of documents may have computed values in it:
`computed([openCount, usersDoc], (count, users) => ...)`.

### `lens(doc, locate): StateSyncLogLens`

A place of a document, to read and to edit. `locate` says how what is there is found, once, and
whoever is given the lens works with that item, knowing neither the document nor the path:

```ts
import { check, computed, draft, lens, reaction, update } from "state-sync-log"

// in this example the board keeps its tasks in an object by id:
// type Board = { tasksById: Record<string, Task> }
const task = lens(doc, (board) => board.tasksById[id])

task() // the task now, the object of the state: undefined if it is not there any more
update(() => {
  draft(task).status = "done" // an edit of the document, on that task
})
check(() => {
  draft(task).status = "done" // whether it would go through
})

// it is a computed value: others are made from it, and follow what they read of it
const title = computed(task, (task) => task?.title)
reaction(task, (task) => task?.status, (status) => notify(status))

// and a lens is made from a lens
const owner = lens(task, (task) => task?.owner)
```

| | |
| --- | --- |
| Reading it | What is there now. `undefined` when `locate` finds nothing: a row may still render once after its item is gone |
| Editing something that is gone | A `StateSyncLogError` with the code `"opError"`: `draft(lens)` throws it, so `update` throws it and `check` gives it. `draft` gives the item, never `undefined` |
| `locate` gives what is not an object of the state (a copy, a string) | A `TypeError`, also when reading: a lens is on something of the state. For a value made from it, there is `computed` |

`locate` runs on the state to read, and on the draft to edit, so it has to depend on what it is
given alone. It works on a list too (`board.tasks.find((task) => task.id === id)`), but that
reads the id of every task before it, and all of that is looked at after each change. To follow
many items one by one, keep them in a record by id.

Editing through lenses, several at once and after the recipe moved things:
[Editing](./03-editing.md#drafttarget-and-drafttargets).

The hooks of [React](./15-react.md) are built on it.

## Status

### `doc.getStatus(): StateSyncLogStatus` and `doc.subscribeStatus(listener): () => void`

The status is everything about the document that is not its state: whether it is in touch with
the server, whether this client's work has arrived, and whether it can still be edited.
`getStatus()` returns it now; `subscribeStatus` calls the listener each time any field changes.

```ts
type StateSyncLogStatus = {
  connection: "offline" | "catchingUp" | "live"
  pendingTxs: number
  hiddenTxs: number
  uncommittedEntries: number
  stopped: StateSyncLogStop | null
  readOnly: boolean
}

// why it stopped, with what only that reason has
type StateSyncLogStop =
  | { reason: "versionRequired"; requiredVersion: number | null }
  | { reason: "validatorFault"; error: unknown }
  | { reason: "unauthorized"; error: StateSyncLogError }
  | { reason: "refused"; error: StateSyncLogError }
  | { reason: "documentDeleted" }
  | { reason: "historyReplaced" }
```

#### `connection`: is this client in touch with the server?

| Value | Meaning | What the user can do |
| --- | --- | --- |
| `"live"` | Up to date, and the server pushes what others do | Everything |
| `"catchingUp"` | Asking the server for what it missed: right after loading from a local copy, and after every reconnection | Everything. What is shown may be a little old |
| `"offline"` | The last call to the server failed. The document retries by itself, waiting longer each time | Read and edit. Edits wait in the outbox ([Offline](./06-offline-and-commits.md)) |

The document works this out from what its connection does. Nothing has to be told that the
network went away or came back, although `doc.resync()` (below) makes it retry at once.

#### `pendingTxs`: has my work arrived?

How many edits of this client the log has not decided yet: the ones not sent (offline), and the
ones sent and waiting for their place in the log. `0` means every edit this client made is
settled: in the document for everybody, or rejected and undone, or discarded
([The life of an edit](./05-life-of-an-edit.md)). It does not say that all of them got in.

```ts
update(() => {
  draft(doc).tags.push("urgent")
})
doc.getStatus().pendingTxs // 1
await doc.whenSynced()
doc.getStatus().pendingTxs // 0
```

It is the number behind "Saving..." and "Up to date", and what to check before letting the user
close the window.

#### `hiddenTxs`: is there saved work that is not shown yet?

Almost always `0`, and only ever above it with [local persistence](./06-offline-and-commits.md).
It counts edits of this client that are saved and waiting to be sent, but that `getState()`
does not show yet. They are counted in `pendingTxs` too.

It happens right after loading from a local copy, when an earlier session left edits unsent and
another tab saved a newer document to that copy meanwhile. The load cannot tell whether that
document already has those edits, and showing one it already has would apply it twice. So they
wait until the first sync says which it is. Then they appear, or leave silently because they
were in already.

For a moment it can also be above `0` in a document that is loaded: when it catches up by
reading a newer committed state that may already hold an edit it had sent, that edit waits in
the same way until the read that follows.

Offline, the wait can last. A user who does not see an edit they made may make it again, and
both would get in, so an application can keep the editor closed meanwhile:

```ts
doc.subscribeStatus(({ hiddenTxs }) => {
  if (hiddenTxs > 0) {
    lockEditor("Checking saved changes with the server…")
  } else {
    unlockEditor()
  }
})
```

Edits made after the document on disk was saved are not affected: they are shown at once.

#### `uncommittedEntries`: how long is the log?

How many entries the log has after the last snapshot. A client that loads the document reads
the snapshot and then replays those entries, so the higher the number, the slower the next
load. A **commit** writes a new snapshot and brings it back to `0`. Documents do this by
themselves ([Commits](./06-offline-and-commits.md#commits)); the number is there for an
application that commits by hand, or wants to show it.

#### `stopped`: can the document go on?

`null` in normal life. Otherwise the document has stopped for good and `stopped.reason` says why. A
stopped document still returns its last state, but every edit throws `"stopped"` and it no
longer talks to the server: the only way forward is to dispose it and, depending on the reason,
load it again.

| `reason` | Why | What to do |
| --- | --- | --- |
| `"versionRequired"` | Somebody runs a newer version than this code has. `requiredVersion` is the one required, when known | Reload the application ([Versions and migrations](./09-versions.md)) |
| `"validatorFault"` | While replaying the log, the rules or a migration threw something that is not a rejection (`error`). In an edit of this client the error is thrown to the caller instead, and the document goes on ([Validation](./04-validation.md#when-the-validator-throws-something-else)) | Fix the rules |
| `"documentDeleted"` | It was deleted on the server | Leave the document |
| `"historyReplaced"` | The server, or this document alone, was restored from a backup, or the document was deleted and another one created under its id ([The server](./07-server.md#restoring-a-backup)) | Dispose of it and load it again |
| `"unauthorized"` | The server no longer lets this client read (`error`) | Log in again, or leave |
| `"refused"` | The server refused something this client sent (`error`) | A bug, or a server with other limits |

More in [Errors](./10-errors.md#a-stopped-document).

#### `readOnly`: may this client edit?

`true` when the server gave this client a read-only connection
([The server](./07-server.md)), or `load` was called with `readOnly: true`. `update` and `emit`
throw `"readOnly"`. Use it to hide or disable what edits:

```ts
editButton.disabled = doc.getStatus().readOnly
```

#### A typical status bar

```ts
doc.subscribeStatus(({ connection, pendingTxs, stopped, readOnly }) => {
  if (stopped) {
    show(`Stopped: ${stopped.reason}`)
  } else if (connection === "offline") {
    show(`Offline, ${pendingTxs} changes waiting`)
  } else if (pendingTxs > 0) {
    show("Saving...")
  } else {
    show(readOnly ? "Read only" : "Up to date")
  }
})
```

### `doc.resync(): void`

Retry now instead of waiting for the next attempt. For a "Retry" button, or the `online` event of
the browser.

```ts
window.addEventListener("online", () => doc.resync())
```
