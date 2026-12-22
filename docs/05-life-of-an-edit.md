# 5. The life of an edit

[Index](./README.md) · Previous: [Validation](./04-validation.md) · Next: [Offline, persistence and commits](./06-offline-and-commits.md)

## Overview

An edit goes through three moments, and it can fail at two of them:

```
 update(...)                the server orders it           every client decides it
 ───────────────▶ pending ─────────────────────▶ in the log ───────────────────────▶ accepted
        │                                                           │
        ▼ throws                                                    ▼
   never existed                                             rejected: undone
```

| Moment | Who decides | How you find out |
| --- | --- | --- |
| 1. Made | This client, against what it sees | `update` / `emit` throw ([Editing](./03-editing.md#when-an-edit-throws)) |
| 2. Ordered | The server: it only gives it a place in the log | `getStatus().pendingTxs` goes down |
| 3. Decided | Every client, against the state the log gives at that place | `tx.whenDecided()`, `subscribeTxRejected` |

Between 1 and 3 the edit is **pending**: it shows in `getState()` and not in
`getSyncedState()`.

## Why an edit that was fine here can be rejected later

Because somebody else's edit got to the server first. The board has two tasks in "doing" and a
limit of three:

```ts
// both see 2 in "doing", so both edits pass locally
const aliceTx = update(() => {
  keyedList(draft(alice).tasks, "id").get("t3")!.status = "doing"
})
const bobTx = update(() => {
  const board = draft(bob)
  keyedList(board.tasks, "id").get("t4")!.status = "doing"
  board.tags.push("mine")
})

bob.getState().tasks[3].status // "doing": optimistic
```

Alice's reaches the server first. When Bob's is decided there are already three in "doing":

```ts
await bobTx!.whenDecided()
// { kind: "rejected", reason: "validation", message: "at most 3 tasks in doing" }

bob.getState().tasks[3].status // "todo": undone
bob.getState().tags // []: the whole transaction, not only the part that broke the rule
```

Every client reaches that same decision, so Alice never sees a fourth task in "doing".

## Following one edit

### The transaction: `tx.decision`, `tx.whenDecided()`, `tx.id`

`update` and `emit` return the transaction they made, and it tells what the log does with it.

```ts
type StateSyncLogTx = {
  readonly id: StateSyncLogTxId
  readonly decision: StateSyncLogTxDecision | null // null while pending
  whenDecided(): Promise<StateSyncLogTxDecision>
}

type StateSyncLogTxDecision =
  | { kind: "accepted" }
  | { kind: "unknown" } // decided while this client was away, and already in a snapshot
  | {
      kind: "rejected"
      reason: "validation" | "opError" | "discarded"
      message?: string
    }
```

```ts
saveButton.onclick = async () => {
  let tx
  try {
    tx = update(() => {
      keyedList(draft(doc).tasks, "id").get(taskId)!.status = "doing"
    })
  } catch (error) {
    return showError(error) // moment 1: refused here
  }
  if (tx === null) {
    return closeDialog() // nothing to change
  }

  tx.decision // null: pending
  const decision = await tx.whenDecided() // moment 3
  if (decision.kind === "rejected") {
    showError(decision.message ?? decision.reason)
  } else {
    closeDialog() // "accepted" or "unknown": the state is what getState() shows
  }
}
```

- `decision` can be read at any time, without waiting: `null` until the log decides, and then
  what `whenDecided` resolves with, the same object every time.
- `whenDecided()` can be called at any time and as many times as needed: if the edit was
  already decided, it resolves at once. While offline it simply waits. It rejects with
  `"stopped"` if the document stops or is disposed before the decision: the edit may still be
  decided later (it is on its way, or kept for the next session), but this object will not know.
  A document that was deleted is a decision, not a stop: its pending edits resolve as
  `"discarded"`.
- `id` is what `subscribeTxRejected` names the transaction by.

| `reason` | Meaning |
| --- | --- |
| `"validation"` | The rules rejected it. `message` is the one given to `failValidation` |
| `"opError"` | An operation could not be applied to the state it met: an item that is gone, an `expect` that does not hold, a text that somebody else edited first ([`editText`](./03-editing.md#editing-a-text)) |
| `"discarded"` | It will not be sent again (one sent before may already be in the log: see `"historyReplaced"` and `"expired"`): it went to [`beforeDiscardLocalChanges`](./06-offline-and-commits.md#beforediscardlocalchanges-info--void--undefined) (the document was deleted, this client lost its permission to write, it was offline for [too long](./06-offline-and-commits.md#being-offline-for-too-long)...). Decided when the edit leaves the document, before that callback runs |

## Hearing about every rejection

### `doc.subscribeTxRejected(listener): () => void`

```ts
type StateSyncLogTxRejected = {
  txId: StateSyncLogTxId
  ops: readonly StateSyncLogOp[] // what the author wrote
  reason: "validation" | "opError"
  message?: string
}
```

```ts
const unsubscribe = doc.subscribeTxRejected((event) => {
  toast(`Your change was undone: ${event.message ?? event.reason}`)
})
```

Edits that an earlier session left in the outbox can be rejected while the document loads. To
hear about those too, take a [`loader`](./10-errors.md#loader-subscribing-before-the-document-loads)
and subscribe before telling it to load:

```ts
const loader = StateSyncLogDoc.loader<Board>({
  connection,
  validate,
})
loader.subscribeTxRejected((event) => toast(`Your change was undone: ${event.reason}`))
const doc = await loader.load()
```

A client is told only about **its own** edits: the ones of this session and the ones a previous
session left in the outbox. In the example above Bob gets the event and Alice gets nothing: for
her, Bob's task never appeared. (Every client does decide every transaction, but the rejections
of others change nothing in what it shows.)

`whenDecided` or `subscribeTxRejected`?

| | `tx.whenDecided()` | `subscribeTxRejected` |
| --- | --- | --- |
| Scope | One edit, where it was made | Every rejection of this client, in one place |
| Tells about acceptance | Yes | No |
| Edits of a previous session (sent after a reload) | No: nobody holds them | Yes |
| Typical use | Close a dialog, advance a wizard | A toast, a log |

Neither can always tell. If this client was away while its edit was decided and a snapshot
that covers it was taken, the part of the log that said what became of it is gone, and the server
keeps no record of rejections. Then `whenDecided` resolves with `{ kind: "unknown" }` and
the listeners of `subscribeTxRejected` are not called: the edit is in `getState()`, or it is not.

```ts
const tx = update(() => recipe(draft(alice)))! // sent, but Alice loses the connection before the answer
await bob.commit() // the snapshot now covers Alice's edit, whatever was decided
// Alice reconnects
await tx.whenDecided() // { kind: "unknown" }
```

It is also what an edit resolves as when another tab of the same browser discarded it as
`"expired"` while this one was offline, and later edits of this one got in: the
`beforeDiscardLocalChanges` of that other tab was told.

Treat both as feedback for the user, never as the only way to learn what the state is: that is
`getState()`.

## Waiting for everything

### `doc.whenSynced(): Promise<void>`

Resolves when the document is up to date and none of this client's edits is pending. It does
not say whether they were accepted.

```ts
await doc.whenSynced()
showMessage("All changes sent")
```

It is what tests use between steps. It rejects if the document stops or is disposed first.

## What a listener sees during all this

```ts
doc.subscribe((state, change) => {
  change.source // "local" at moment 1; "remote" when something arrives
  change.rebased // true when pending edits of mine were undone and applied again on top
})
```

- **Moment 1**: one call, `source: "local"`.
- **Somebody else's edit arrives while mine is pending**: one call, `source: "remote"`,
  `rebased: true`. `state` is the synced state with their edit, plus mine applied again.
- **Mine is confirmed, with nothing in between**: no call. The state did not change.
- **Mine is rejected**: one call, `source: "remote"`. In `getAppliedOps()` it shows as undone.

## Transaction ids

A `StateSyncLogTxId` is the string `${clientId}:${sequence}`. Each session of a document has its own client
id, so ids are unique in the document. Use them only to match what `update` returned with an
outcome or an event.
