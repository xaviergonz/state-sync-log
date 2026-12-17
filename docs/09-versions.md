# 9. Versions and migrations

[Index](./README.md) · Previous: [Connections and transports](./08-connections-and-transports.md) · Next: [Errors](./10-errors.md)

## Overview

Every client must decide every transaction the same way, so every client must run the same
rules on a state of the same shape. But rules and shapes are code, and code is released
gradually: for a while some users run the old release and some the new one.

`version` is the number of the release of your code that last changed the rules, the shape of
the state, or both: 1 until such a release, then 2, 3... The rules are those of this version,
and `migrations` says what each version that changed the shape of the state did to it. As soon as a
client on a newer version that may write connects to a document, the server makes that version
the one the document requires, and the clients on older code **stop** instead of deciding with
rules that no longer apply, or editing a state they do not understand. That client then
**upgrades** the document: it decides what is in it under its version and commits the result.
From that commit on, the document is of the new version, for everybody.

The boundary: the server keeps two numbers per document (the version it requires, and the
version of the code that made its last commit) and compares them with the one each call of a
client says. It runs no migration and no rule, and it needs no deploy when you release a
version.

## The schema: `version`, `migrations` and the rules

They are options of `StateSyncLogDoc.load`, and of `StateSyncLogDoc.readState`. Together they
are a `StateSyncLogSchema<State>`, which can be kept in one place and spread into both:

```ts
type StateSyncLogSchema<State> = (
  | { version?: number } // 1 by default
  // migrations go with the `version` they lead to: by the version that made the change, from 2
  // to `version`
  | { version: number; migrations?: { [version: number]: (draft: any) => void | undefined } }
) & ( // the rules of this version: one of the two, or neither
  | { validate?: StateSyncLogValidate<State>; applyTx?: never }
  | { applyTx: StateSyncLogApplyTx<State>; validate?: never }
)

export const boardSchema: StateSyncLogSchema<Board> = { version: 2, validate }
const doc = await StateSyncLogDoc.load<Board>({ connection, ...boardSchema })
```

| Code | Its version |
| --- | --- |
| Nothing | 1, with no rules: every transaction that applies is valid |
| `validate` | 1 |
| `version: 2, validate` | 2. Version 2 changed only the rules |
| `version: 3, migrations: { 3: migrate }, validate` | 3. Version 3 also changed the shape of the state |

- **A whole number from 1.** Anything else throws `"invalidValue"` when the document is loaded,
  and so does a migration under a key that is not a whole number from 2 to `version`, or
  `validate` and `applyTx` together.
- **Only the rules of this version.** The rules of earlier versions are never run again, so
  they are not kept: a release that changes them raises `version` and replaces `validate`.
- **Migrations only accumulate.** One that has shipped is never changed or removed: every
  client must agree on which versions migrate, and on what each migration does.

## Releasing new rules

Release 1:

```ts
const doc = await StateSyncLogDoc.load<Board>({
  connection,
  validate,
})
```

Release 2 adds a rule: at most 3 tags.

```ts
const validateV2: StateSyncLogValidate<Board> = (board) => {
  validate(board) // the rules of release 1: they throw if one does not hold
  if (board.tags.length > 3) {
    failValidation("at most 3 tags")
  }
}

const doc = await StateSyncLogDoc.load<Board>({
  connection,
  version: 2,
  validate: validateV2,
})
// somebody runs newer code than this
doc.subscribeStatus(({ stopped }) => {
  if (stopped?.reason === "versionRequired") {
    location.reload()
  }
})
```

What happens when the first client on release 2 **opens** the document:

```ts
// `old` runs release 1 and has the document open
const fresh = await StateSyncLogDoc.load<Board>({
  connection,
  version: 2,
  validate: validateV2,
})

// a moment later, on the old client
old.getStatus().stopped // { reason: "versionRequired", requiredVersion: 2 }
old.emit(ops) // throws "stopped"
// its subscribeStatus listeners were told

// on the new client, the new rule is in force
update(() => {
  draft(fresh).tags.push("a fourth tag")
}) // throws "validation"
```

1. The first thing the new client does on its connection, before it reads anything, is to tell
   the server its version, and that it means to write. The server sees that it is newer than
   the one the document requires, stores it as the required one, and tells everybody connected.
2. Clients on version 1 stop when they are told. They keep their unsent edits (with
   `persistence`) to send them after reloading with the new code. One that missed the notice
   stops the next time it writes: the server refuses it.
3. The server takes no edit for the document until it is upgraded. The new client reads what
   there is, decides the transactions after the last commit again, with version 2, and
   commits the result. It does so by itself, also with `autoCommit: false`.
4. From that commit on the document is of version 2: the server takes edits again, from
   clients on version 2 only.

The new client is usable meanwhile: `load` resolves before step 3 ends, the state it shows is
the one it is about to commit, and `update` works. Its edits wait, pending, and are sent once
the document is upgraded. `await doc.commit()` resolves when it is.

A client on version 1 that opens the document later cannot: `load` rejects with
`"versionRequired"`, and the error says which version is required. Listeners subscribed on a
`StateSyncLogDoc.loader` hear the stop too.

```ts
try {
  const doc = await StateSyncLogDoc.load<Board>({ connection, ...boardSchema })
  doc.subscribeStatus(({ stopped }) => {
    if (stopped?.reason === "versionRequired") {
      location.reload()
    }
  })
} catch (error) {
  if (isStateSyncLogError(error, "versionRequired")) {
    error.requiredVersion // 2
    location.reload() // or a banner: there is newer code to load
  } else {
    throw error
  }
}
```

So an application handles it in two places: the `catch` of `load`, for a document that does
not load, and the status, for one that had loaded. A client that loads **from its local copy**
is of the second kind: it shows that copy, and stops when it reaches the server.

`error.requiredVersion`, and `stopped.requiredVersion`, are not there (`null`) when what is newer is
the library and not the version of your code: the format of its entries, or the protocol its
server speaks ([Connections and transports](./08-connections-and-transports.md#the-version-of-the-protocol)).
The answer is the same, load newer code.

## Changing the shape of the state

A version with a migration changes the data: a property is renamed, a string becomes an object,
a list becomes a map. The migration gets a draft of the state in the shape of the version
before and changes it into the shape of its own, as a recipe of `update` does: it returns
nothing.

Release 3 renames `tags` to `labels`, and release 4 gives each label a color:

```ts
type Board = { tasks: Task[]; labels: { name: string; color: string }[]; settings: Settings }

const doc = await StateSyncLogDoc.load<Board>({
  connection,
  version: 4, // version 2 changed only the rules: it has no migration
  migrations: {
    3: (board) => {
      board.labels = board.tags
      delete board.tags
    },
    4: (board) => {
      board.labels = board.labels.map((name: string) => ({ name, color: "grey" }))
    },
  },
  validate: validateV4, // written for the shape of version 4, and only for it
})

doc.getState().labels // [{ name: "urgent", color: "grey" }], whatever version the document was at
```

A document at version 1 goes through the migrations of 3 and 4, in order. One at version 3
goes through the one of 4. The draft is not typed: it is in the shape of an older version.

### What happens to a document

| | |
| --- | --- |
| The new client connects, and may write | The server requires its version from then on: the clients on older code stop, as with new rules, and the server takes no edit until the document is upgraded |
| It loads | It migrates the state it reads, and shows it migrated |
| It is up to date | It commits the migrated state, whatever `autoCommit` says. The server and everybody who loads later find the document in the new shape, and never run the migration |
| It leaves before it commits | Nothing is lost: the document requires the new version and is still stored in the old shape. The next client on the new code that may write migrates it and commits |
| Two clients on the new code open it at once | Both migrate, one commit is registered, and the other client finds that it holds the same state |
| The new client is read-only | It requires nothing, and nobody stops. It cannot upgrade the document: it migrates what it reads in memory and shows it in the new shape, while the others go on editing with the old code |

So a document has two numbers, and they move at different moments: the version it **requires**
from clients, which goes up when new code connects to write, and the version its state is
**stored** in, which goes up at the commit of that code a moment later
(`readCommittedState().version`, [The server](./07-server.md#reading-a-document-on-the-server)).
Between the two the document is being upgraded: it can be read by the new code, and written by
nobody.

### Read-only clients on new code

A client that only reads (`readOnly: true`, or a read-only connection) cannot commit, so it
does not upgrade a document, and it does not stop the clients that are editing it with older
code. It loads all the same: it migrates what it reads, in memory, and shows the document
in the shape its code knows, while the others go on editing it in the old one:

```ts
const doc = await StateSyncLogDoc.load<Board>({ connection, ...boardSchema, readOnly: true })
doc.getState() // migrated, although the document is still stored in the old shape
```

Each state the old code commits meanwhile is read again from the server and migrated again,
so such a reader costs a little more until a client that may write has upgraded the document.
A server process that only needs the state once can use `readSnapshot()` or
`StateSyncLogDoc.readState`, which migrate in memory too
([The server](./07-server.md#reading-a-document-on-the-server)).

### What happens to the edits of the old clients

An edit says "set `tags[2]` to this string". After the migration there is no `tags`, so:

| An edit written for the old shape | What happens |
| --- | --- |
| Was committed when the new client loaded | Kept: it is part of the state that is migrated |
| Was in the log, not committed, when the new client loaded | Migrated and decided again under the new rules, which may reject it (below, "one exception") |
| Was on its way to the server when the new client connected | Refused by the server: it takes nothing from old code from then on. It stays in the outbox of its author |
| Was waiting in the outbox of a client that then reloads with the new code | Dropped without sending it. `beforeDiscardLocalChanges` is called first, with `reason: "outdatedVersion"` ([Offline](./06-offline-and-commits.md#beforediscardlocalchanges-info--void--undefined)) |

So a version that migrates **loses the unsent edits of the clients on the version before**. A
version that only changes the rules does not: its edits still make sense, and are sent after
the reload.

### Writing a migration

- **The same result in every client.** Every client on the new code runs the migration by
  itself, on the same state, and all must end with the same one. Use nothing that is not in the
  state: no random ids, no dates, no locale, no data of the user. A migration that needs an id
  derives it from what is there (`${task.id}-label`).
- **It runs once per document**, in the first client on the new code that opens it to write
  (and in any other that opens it before that commit lands).
- **It is not checked by the rules.** `validate` decides transactions, and a migration is not
  one. What it leaves must be a state the new rules are happy to edit.
- **It never changes once released.** A fix is another version with another migration.
- **If it throws, the document stops** (`stopped.reason` is `"validatorFault"`, and `load` rejects with
  what it threw), and it stays closed for everybody: it requires the new version and nobody
  can upgrade it. Release a fix, or take the version back (below).
- **What it returns is stored as any state is**, whatever its size: a long string goes up in
  pieces of about 4,000 characters (16,385 at most), not as one blob of its size, and `maxEntryBytes` bounds transactions, not a
  migration.

## What to bump the version for

| Change | What changes in the schema |
| --- | --- |
| A rule is added, removed or changed | `version` + 1, and the new `validate` |
| A new optional field, read with a default | Nothing, or `version` + 1 if the rules use it |
| A property is renamed, moved or changes its type | `version` + 1, a migration under it, and `validate` |
| A new required field | `version` + 1, a migration that fills it in, and `validate` |
| UI code, styles, anything the rules and the state type do not depend on | None |

## Taking a version back

The version a document requires only goes up by itself. If release 2 is rolled back after one
client opened a document with it, clients on release 1 stay stopped on that document. The
server can lower it:

```ts
await store.doc(docId).setRequiredVersion(1)
```

It can be lowered only down to the version the document is stored in
(`readCommittedState().version`): anything lower rejects with `"invalidValue"`. So it works
**while release 2 has not upgraded the document**: the client that required version 2 left
before its commit, or its migration throws. Clients on version 1 can then open the document
and edit it again. Once a client on release 2 has upgraded it, which a client that may write
does as soon as it opens it, the document is of version 2: the fix is a release 3 with the
old rules, and with a migration back if release 2 had one.

Lower it once the clients on the newer version are gone: one that is still connected requires
its version again the next time it talks to the server, and upgrades the document.

## Things to know

- **Rules alone do not touch committed data.** New rules decide the transactions after the last
  commit. If the committed state already breaks them, what happens depends on how the rules are
  written: rules that check the whole state reject every edit until one repairs it; rules that
  check only what changed ([Validation](./04-validation.md#validating-only-what-changed)) leave
  it in place until that part is edited. Either accept what the old rules accepted, or add a
  migration that repairs it.
- **One exception to "decided is decided".** A transaction that was accepted but not yet
  committed can turn out rejected when new code upgrades the document, because it is decided
  again under the new rules. Once committed, an outcome never changes.
- **Opening a document to write with the new release stops everybody on the old one**, on that
  document. There is no gradual rollout within a document: once one user on the new code opens
  it, the others on it need the new code. Serve it to everybody before relying on it.
- **Any client that may write raises the version**, and upgrades the document. A client that
  says a version by mistake (a preview build pointed at production) stops the others, and
  once it has committed, the document is of that version for good. Give such builds read-only
  connections, or their own store.
- **Code of yours that opens documents is a client too.** A bot or a server process that uses
  `StateSyncLogDoc` with the new `version` on a connection that may write stops every user
  on the old release the moment it opens a document. Deploy it after the clients, not before. Code that only needs the state
  can use `storeDoc.readSnapshot()` and `StateSyncLogDoc.readState`, which say no version
  and stop nobody ([The server](./07-server.md#reading-a-document-on-the-server)).
- **The first load after a release that migrates can be slow.** For the client that upgrades
  the document, each edit of the old shape still in the log costs one run of the migration
  over the whole state: with 400 such edits on a list of 20,000 elements, about 5 seconds
  instead of 0.2. It commits at once, so it is paid once per document.
- **The server checks every write of a connection**: each one says the version of the code
  that makes it, and it is taken only if that is the version the document requires. Code of
  your own server that writes through a connection says one too, and is refused like any
  client if it is another.
- **No edit of an old client slips in.** One that was on its way when the new client
  connected is refused, and what the document holds after the upgrade was all written, or
  decided again, by the new code.
- **Upgrading needs the server.** A client on new code that loses the network goes on showing
  its state and its own edits, and says its version when it reconnects. One that starts on
  new code with no network opens the copy the old code left (below), and upgrades the
  document when it reaches the server. Only when that copy cannot be used (there is none, or
  the migration throws on it) does `load` need the server, and reject with `"unavailable"`
  without it.
- **An `applyTx` that reads the operations of a transaction** (`context.txOps` of `apply`) gets,
  for an edit written in an older shape, the operations that change the migrated state, not
  the ones its author wrote: a guard (`expectUnchanged`) the author added is not among them.
  Validators are not given operations.
- **If you lower the required version by hand** (`setRequiredVersion`) while a client on the
  new code is still connected, old code may write again for a moment. Nothing of it is lost:
  the new client requires its version again, reads those edits, and its commit covers them.
- **A local copy written by another version is reused**: it holds what the server said, not
  what that code made of it, so after an update the document still opens offline. The new code
  shows it migrated and decided under its rules, and upgrades the document when it reaches the
  server. Pending edits are kept, unless a migration lies in between.
- **The server reads the state in the shape of its last commit.**
  `storeDoc.readCommittedState()` returns that `version` next to the state
  ([The server](./07-server.md#reading-a-document-on-the-server)). A document created with
  `store.createDoc({ initialState, version })` is born in the shape of that version, requires
  it, and is not migrated to it.
