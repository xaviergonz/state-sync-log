# 10. Errors

[Index](./README.md) · Previous: [Versions and migrations](./09-versions.md) · Next: [Your own transport and storage](./11-custom-transport-and-storage.md)

## Overview

Things go wrong in five different ways, and each has its own channel:

| What went wrong | Channel | Example |
| --- | --- | --- |
| A call cannot do what it was asked | It **throws** (or rejects) a `StateSyncLogError` | `update` breaks a rule |
| The calling code misused the library | It **throws** a `TypeError` | `draft(doc)` outside a recipe |
| The log rejected an edit that was fine when it was made | **`subscribeTxRejected`**, `tx.whenDecided()` | Somebody else took the last slot |
| Something failed in the background, and the document goes on | **`subscribeFault`** gets a `StateSyncLogFault` | The disk is full |
| The document cannot go on | **`getStatus().stopped`**, told to `subscribeStatus` | The document was deleted |

Being offline is none of them: it is a state (`getStatus().connection`), and the document deals
with it.

## Errors that are thrown

### `StateSyncLogError` and `isStateSyncLogError(error, ...codes)`

What the library throws for what a correct program can meet. A misuse of the library by the
calling code throws a `TypeError` instead ([below](#misuse-throws-a-typeerror)).

```ts
import { draft, isStateSyncLogError, StateSyncLogError, update } from "state-sync-log"

try {
  update(() => recipe(draft(doc)))
} catch (error) {
  if (isStateSyncLogError(error, "validation", "opError")) {
    showMessage(error.message)
  } else if (isStateSyncLogError(error, "readOnly")) {
    showMessage("You cannot edit this board")
  } else {
    throw error // not ours: a bug in the recipe, for example
  }
}

isStateSyncLogError(error) // any StateSyncLogError
error instanceof StateSyncLogError // the same
error.code // "validation"
```

With codes, `isStateSyncLogError` narrows `error.code` to them: after
`isStateSyncLogError(error, "validation", "opError")`, `error.code` is
`"validation" | "opError"`.

Your own code makes one with `new StateSyncLogError(code, message?, options?)`. `message` is
the code itself if left out, and `options` takes `requiredVersion` (with `"versionRequired"`),
`maxEntryBytes` (with `"tooLarge"`, for an entry larger than the store takes), `history` (with
`"historyMismatch"`: the generation of the store and the incarnation of the document under the
id, null for none) and `cause`, as any `Error` does:

```ts
new StateSyncLogError("unavailable", "the database is down", { cause: error })
new StateSyncLogError("versionRequired", undefined, { requiredVersion: 3 })
new StateSyncLogError("tooLarge", undefined, { maxEntryBytes: 256 * 1024 })
new StateSyncLogError("historyMismatch", undefined, {
  history: { generation: "g2", incarnation: "i1" },
})
```

The codes are a closed, typed list: a misspelt one does not compile, and the editor completes
them.

```ts
type StateSyncLogErrorCode =
  | "validation"
  | "opError"
  | "invalidValue"
  | "tooLarge"
  | "outboxFull"
  | "readOnly"
  | "stopped"
  | "notFound"
  | "unauthorized"
  | "unavailable"
  | "alreadyExists"
  | "missingBlob"
  | "versionRequired"
  | "historyMismatch"

isStateSyncLogError(error, "notFond") // does not compile
```

Every code, and where it comes from:

| `code` | Thrown by | Meaning |
| --- | --- | --- |
| `"validation"` | `update`, `emit` | The rules reject the resulting state. `message` is the one given to `failValidation` |
| `"opError"` | `update`, `emit` | An operation cannot be applied to the current state |
| `"invalidValue"` | `update`, `emit`; a connection | A value is not valid JSON; an argument has the wrong shape |
| `"tooLarge"` | `update`, `emit`; a connection; `load` | Bigger than `maxEntryBytes`, or than one of the [fixed limits](./07-server.md#fixed-limits) of the server. From `load`: the id of the document is too long |
| `"outboxFull"` | `update`, `emit` | `maxOutboxBytes` reached |
| `"readOnly"` | `update`, `emit` | This client may not write |
| `"stopped"` | `update`, `emit`, `commit`, `whenSynced`, `tx.whenDecided()`, `load` | The document is stopped or disposed (for `load`: disposed while it was loading, or replaced meanwhile by another one, and then it can be loaded again) |
| `"notFound"` | `load`; the store | The document does not exist |
| `"unauthorized"` | `load`, `commit`; a connection | The server refuses; a read-only client asked to commit |
| `"unavailable"` | `load`, `commit({ force: true })`; a connection | The server cannot be reached right now, or this client has [1000 documents](./07-server.md#fixed-limits) in use on the channel already (`message` says so): there is room for another once it disposes of one. Also how a store refuses a write that says a newer version than the document requires, and an `append` to a document that is being upgraded |
| `"alreadyExists"` | `store.createDoc` | There is a document with that id |
| `"missingBlob"` | A connection, a storage | A commit names a blob that was not uploaded, or its `root` is not a blob that is kept |
| `"historyMismatch"` | A connection, a storage | A write (`append`, `commit`, `putBlobs`, `touchBlobs`) made for another history of the document than the one there is now: a backup was restored under a connection that stayed up, the document was deleted and created again under its id, or it was restored on its own. Nothing was written. The error says the history the store is on (`error.history`), and the document ends at once (`stopped: { reason: "historyReplaced" }`); without it, the document waits and reads again, and the read says what became of it. A protocol server also answers it, without a history, to a write stated for another document than the one it asked `access` for, and to a `getBlobs` when another document is under the id once the blobs are read: the document reads its head again. A `sync` that says the document it is for (`expected`) gets it too under another one: the protocol server asks it again itself, so a client does not see it for a `sync` |
| `"versionRequired"` | `StateSyncLogDoc.load`, a connection | The document requires a newer version than the one of this code (`load` rejects, with that version in `error.requiredVersion`; an `append` or a `commit` that says a lower one is refused), or the server no longer speaks the protocol of this version of the library. A loaded document stops with `stopped: { reason: "versionRequired", requiredVersion }` |

On the server, the same class is what your code throws to refuse a client:

```ts
new StateSyncLogWebSocketServer({
  socket,
  store,
  access: (docId) => {
    if (!canRead(user, docId)) {
      throw new StateSyncLogError("unauthorized")
    }
    return {}
  },
})
```

### Misuse throws a `TypeError`

The rule: a `StateSyncLogError` is for what a correct program can meet (a value that is not
JSON in an edit, a rule that rejects, an item somebody else removed, a server that cannot be
reached). What only a bug in the calling code causes throws a `TypeError` instead, at once:
`draft` called outside a recipe, `sortList`, `keyedList`, `orderedMap` or the other helpers
called outside a recipe or on something that is not a draft, `editText` on a property that holds
something that is not a string or with an edit past the end of it, an edit of an item that
`keyedList` handed out while it is not the first one with its key in its list, a draft put
inside itself or inside something it holds ([Editing](./03-editing.md#positions-and-keys)), a
recipe that returns a promise, options that make no sense (a `version` that is not a whole
number from 1, migrations of versions it does not have, `validate` with `applyTx`, a negative
limit of the store).

Other errors that are not `StateSyncLogError`s are bugs too: in a recipe, in a validator
([Validation](./04-validation.md#when-the-validator-throws-something-else)), or in the library.

An id that `keyedList` or `orderedMap` is asked about and that is not there (or, for `add`,
that is taken) is not a misuse: somebody else may have removed the item a moment ago. It is
an `"opError"`, which `check` gives as its answer. So is a property that `editText` is asked
to read or edit and that is not there, or is `null`.

## Rejections

Covered in [The life of an edit](./05-life-of-an-edit.md). In short:

```ts
doc.subscribeTxRejected(({ txId, reason, message }) => {
  // only edits of this client. reason: "validation" | "opError"
})

const tx = update(() => recipe(draft(doc)))
tx?.decision // null while pending, and then what whenDecided gives
await tx?.whenDecided()
// { kind: "accepted" } | { kind: "unknown" } | { kind: "rejected", reason: "validation" | "opError" | "discarded" }
```

## Faults

### `doc.subscribeFault(listener: (fault) => void): () => void`

A fault is something that went wrong in the background while the document goes on. What stops
the document is not a fault: it is in [`getStatus().stopped`](#a-stopped-document).

```ts
type StateSyncLogFault =
  | { kind: "persistence"; error: unknown }
  | { kind: "divergence"; through: number }
```

| `kind` | What happened | The document |
| --- | --- | --- |
| `"persistence"` | The local disk failed | Goes on in memory, and retries |
| `"divergence"` | A snapshot somebody committed is not what this client computed | Adopts the snapshot and goes on |

```ts
const loader = StateSyncLogDoc.loader<Board>({
  connection,
  validate,
})
loader.subscribeFault((fault) => {
  report(fault)
  if (fault.kind === "persistence") {
    showBanner("Changes are not being saved on this device")
  }
})
const doc = await loader.load()
```

`"divergence"` means two clients decided differently, which should not happen: rules that are
not deterministic, clients running different rules under the same `version`, or a client that
committed a wrong snapshot. It is detected, not prevented.

## A stopped document

`getStatus().stopped` is `null`, or a `StateSyncLogStop` that says why the document cannot go
on:

```ts
type StateSyncLogStop =
  | { reason: "versionRequired"; requiredVersion: number | null }
  | { reason: "validatorFault"; error: unknown }
  | { reason: "unauthorized"; error: StateSyncLogError }
  | { reason: "refused"; error: StateSyncLogError }
  | { reason: "documentDeleted" }
  | { reason: "historyReplaced" }
```

| `reason` | Why | What to do |
| --- | --- | --- |
| `"versionRequired"` | Somebody runs a newer version than this client. `requiredVersion` is the one required, or `null` when the server no longer speaks the protocol of this version of the library | Reload with the new code ([Versions and migrations](./09-versions.md)) |
| `"validatorFault"` | While replaying the log, `validate` or `applyTx` threw something that is not a rejection, or a migration threw. It would throw again each time the entry is read. In an edit of this client the error is thrown to the caller instead, and the document goes on | Fix the rules |
| `"documentDeleted"` | It was deleted on the server. A client that is connected when it happens is told at once, also if another document is created under its id right after | Leave the document |
| `"historyReplaced"` | The store is of another generation than the one this client knew, or the document of another incarnation, or of the same ones and behind where this client had read: a backup was restored ([The server](./07-server.md#restoring-a-backup)), the document alone was restored ([Restoring one document](./07-server.md#restoring-one-document)), or it was deleted and another one created under its id. Told while `getState()` is still what the user was seeing. Edits the server had accepted and no longer has are not listed: this stop is what says there may be some. Unsent edits go to `beforeDiscardLocalChanges` first (when the generation and the incarnation are the same and there is a local copy, they stay in it and the next load sends them) | Dispose of it and load it again |
| `"unauthorized"` | The server refused a read: it no longer lets this client read | Log in again, or leave |
| `"refused"` | The server refused something this client sent, for its size or shape | A bug, or a server with other limits |

The same delete followed by a create under the same id stops a client that was connected with
`"documentDeleted"`, and one that was offline then with `"historyReplaced"` (it finds out on its
next read, when the document is already the new one). Do not tell the two apart in the
application: either way the document the client had is gone, and loading the id again gives the
one there is now, if any.

```ts
doc.subscribeStatus(({ stopped }) => {
  if (stopped?.reason === "versionRequired") {
    showBanner("A new version is available: reload the page")
  }
})
```

A stopped document:

```ts
doc.getState() // still works: the last state it had
update(() => recipe(draft(doc))) // throws "stopped"
await doc.whenSynced() // rejects with "stopped"
```

It does not start again. Dispose it and load a new one when the cause is gone.

Losing the permission to **write** does not stop a document: it becomes read-only
(`getStatus().readOnly`), its pending edits are discarded after `beforeDiscardLocalChanges`, and
it keeps showing everybody else's changes.

## Every listener at a glance

| Method | Called when |
| --- | --- |
| `subscribe` | The state changed |
| `subscribeStatus` | The status changed, a stop too |
| `subscribeTxRejected` | The log rejected an edit of this client |
| `subscribeFault` | A fault |

And one option of `load`, which is not a subscription because there is one of it, and it is the one chance to keep what
it is given: `beforeDiscardLocalChanges`, called when local work is thrown away.

### `loader`: subscribing before the document loads

`load` gives the document when it has loaded, and things happen before that: the log is
replayed, edits left by an earlier session are decided, a disk fails. `loader` is the same
load in two steps: it returns at once what can be subscribed to, and its `load()` starts the
load:

```ts
const loader = StateSyncLogDoc.loader<Board>({
  connection,
  validate,
})
loader.subscribeTxRejected((event) => toast(event.message ?? event.reason))
loader.subscribeFault((fault) => report(fault))
const doc = await loader.load()
```

If the document requires newer code, the listeners of `subscribeStatus` hear the stop
(`stopped.reason` `"versionRequired"`), and `load()` rejects with `"versionRequired"`
([Versions and migrations](./09-versions.md)).

- What `loader` returns is not the document: it has `subscribe`, `subscribeStatus`,
  `subscribeTxRejected`, `subscribeFault`, `getStatus()`,
  `dispose()` and `load()`, and nothing else. There is no `getState` or `update` to call before
  there is a state.
- Nothing happens until `load()` is called: the connection and the disk are not asked for
  anything. Subscribe before calling it, and nothing that happens while loading is missed.
- `load()` returns what `StateSyncLogDoc.load` does: the document, or the error of a load that
  failed. Called again, it returns the same promise.
  `StateSyncLogDoc.load(options)` is `StateSyncLogDoc.loader(options).load()`.
- `dispose()` ends the load, and `load()` rejects with `"stopped"`. A screen that closes while
  its document loads does not have to wait for it.
- A listener subscribed there is like any other, and goes on after the load: it is subscribed
  to the document `load()` gives. Each `subscribe...` returns the function that removes it.

  ```ts
  loader.subscribe((state) => render(state)) // the state comes with the call
  ```
- It also hears what happens in a load that fails.
- A listener that needs the document takes it from a variable that is set once it has loaded.
  Until then there is no document to read, and the event is all there is:

  ```ts
  let doc: StateSyncLogDoc<Board> | null = null

  const loader = StateSyncLogDoc.loader<Board>({
    connection,
    validate,
  })
  loader.subscribeTxRejected((event) => {
    if (doc !== null) {
      showConflict(event, doc.getState())
    } else {
      // while loading: an edit an earlier session left unsent
      toast(`A change from your last visit was undone: ${event.reason}`)
    }
  })
  doc = await loader.load()
  ```
- Subscribing after the load is fine for what only matters from then on (a component that
  shows rejections while it is mounted).
