# 12. Undo and redo

[Index](./README.md) · Previous: [Your own transport and storage](./11-custom-transport-and-storage.md) · Next: [Ephemeral state](./13-ephemeral-state.md)

## Overview

`state-sync-log/undo` adds an undo and redo manager to a client. It records the edits of one
`StateSyncLogDoc` instance (one tab, one process) and undoes them with new transactions (**txs**,
from here on), which go through the log like any other edit: the other clients see the undo as
an edit of yours.

```ts
import { draft, update } from "state-sync-log"
import { createUndoManager } from "state-sync-log/undo"

const undo = createUndoManager(doc, { maxSteps: 100 })

update(() => {
  draft(doc).title = "Groceries"
})

const result = undo.undo()
if (result.kind === "nothing") {
  showMessage("nothing to undo")
} else {
  console.log("undone", result.step.txIds, "skipped", result.skipped.length)
}

undo.redo()
```

Every method of the manager works detached from it, as those of `StateSyncLogDoc` do:
`onClick={undo.undo}` and `const { undo, redo } = createUndoManager(doc)` are fine.

What it is not:

- It does not undo the edits of other clients, and it is not shared between tabs. A reload
  starts with empty stacks.
- It does not rewrite history: an edit that was undone stays in the log, followed by its undo.

An undo is written for the document as it is when it is used, not as it was when the edit was
made: an edit made by key is undone by key, and a step that somebody else's edit has made
impossible to undo safely is skipped instead of overwriting their work
([How an edit is undone](#how-an-edit-is-undone)).

The examples of this page use a small document of their own,
`{ title: string; count: number; lastOpened: number }`.

## Steps and the stacks

Every tx the document emits is a step of the undo stack: an `update` with its recipe is one tx,
so it is one step. A step is undone or redone whole, in one tx, or not at all.

```ts
undo.canUndo // whether some step of the undo stack can be applied now
undo.undoStack // the steps, bottom to top: { kind, txIds }
undo.undoStack.length // how many steps there are (cheap)
undo.canRedo
undo.redoStack
```

A step is a frozen `{ kind, txIds }`: `kind` is `"edit"` (txs of the application), `"undo"` (the
tx that undid a step, on the redo stack) or `"redo"` (the tx that redid one, on the undo stack),
and `txIds` its txs in the order they were emitted. The same step is the same object while its
txs do not change (a group adds one, the log rejects one), so it can be compared by identity or
used as a React key; the stack arrays are frozen too, and the same until the stacks change.

- **Skip and continue.** `undo()` walks the stack from the top. A step that cannot be applied
  now (its guards fail, or the rules reject it) stays where it is; the first one that applies
  goes to the top of the redo stack, as its inverse. `redo()` is the same the other way. The
  result says which step was applied, which were skipped and why, and the tx it emitted. A step
  whose undo would change nothing now (somebody already did it) is skipped too.
- `canUndo` and `canRedo` run the guards of the steps, from the top, on the state now. They do
  not run validation, so `undo()` can still skip a step that the rules reject. They are computed
  when read and kept until the state or the stacks change. `undoStack.length > 0` is the cheap
  test.
- **Read-only.** While the document is read-only (`doc.getStatus().readOnly`), `canUndo` and
  `canRedo` are `false`, and `undo()` and `redo()` do nothing: they give
  `{ kind: "nothing", skipped: [] }` and leave the stacks as they are.
- A new recorded edit empties the redo stack. An edit that changes nothing (a `setIf` whose
  condition does not hold, a set of the value already there) is not a step and leaves the redo
  stack as it is. If it gets an effect once the log orders another client's edit before it, it
  becomes a step then, in its place, and drops the redo steps made before it (an undo made after
  it stays); if it is decided with no effect, it is gone.
- `maxSteps` is the most steps each stack keeps; the oldest one goes. It is a whole number, 0
  or more, or `Infinity`; anything else throws a `TypeError`.
- A step whose edit the log rejects, or that is discarded, leaves the stack. So does a step with
  a tx whose fate the log no longer tells (a session that comes back after a compaction): the
  whole step goes, a group included, and if it was an undo the step it undid does not come back.
- The stacks are emptied when the document stops (`dispose`, or a fault).

What `undo()` and `redo()` give says what they did, by `kind`:

```ts
const result = undo.undo()
if (result.kind === "applied") {
  console.log("undone", result.step, "with the tx", result.tx.id)
}
for (const { step, reason } of result.skipped) {
  console.log("skipped", step.txIds, reason)
}
```

Each skipped step, from the top, comes with why:

| Reason | Why it was skipped |
| --- | --- |
| `"inapplicable"` | Its guards do not pass on the state now, or its undo (or redo) would change nothing |
| `"validation"` | The validator refused its undo (or redo) |
| `"opError"` | Its undo (or redo) could not be applied (the `"opError"` the emit threw) |
| `"tooLarge"` | Its undo (or redo) is larger than an entry may be |

### Not recording, and several txs as one step

```ts
undo.withoutUndo(() => {
  update(() => {
    draft(doc).lastOpened = Date.now()
  })
})

undo.withGroup(() => {
  // several txs, one step
  update(() => {
    draft(doc).count += 1
  })
  update(() => {
    draft(doc).title = "Counted"
  })
})

// a group that lives longer: a burst of keys, a drag
const group = undo.createGroup()
try {
  await drag((move) => {
    group.run(() => moveTheCard(move))
  })
} finally {
  group.end()
}
```

`run` after `end` throws a `TypeError`. End a group in a `finally`, so that one that throws ends
too. A group's step grows while it is the newest: once it was undone, or another edit or redo
was made after it (one that changed nothing so far included), what the group emits goes in a new
step.

The function given to `withoutUndo`, `withGroup` and `run` must be synchronous: only what it
emits before it returns is in the scope. One that returns a promise (or any thenable) is refused
by the types, and at run time throws a `TypeError` once it has returned, with the scope closed.
For a group that spans awaits, call `run` for each synchronous part, as the drag above does.

Code that should not be recorded whether or not the document has a manager (a binding, a library)
can use the `withoutUndo` function of `state-sync-log/undo`: it runs `fn` without recording if
the document has a manager, and plainly if it has none, and gives what `fn` returns.

```ts
import { withoutUndo } from "state-sync-log/undo"

withoutUndo(doc, () => {
  update(() => {
    draft(doc).lastOpened = Date.now()
  })
})
```

### State that goes with a step

`attachedState` saves application state (the selection, the focus) as each step starts and as it
ends, and gives back the saved one when the step is undone or redone. A step ends once the code
that emitted its tx has returned (the save runs in a microtask, so a handler that types and then
moves the caret saves the caret where it left it), as its group ends, or earlier if an undo, a
redo or the next step comes first:

```ts
const undo = createUndoManager(doc, {
  attachedState: {
    save() {
      return selection.get()
    },
    restore(saved) {
      selection.set(saved)
    },
  },
})
```

`restore` is given what `save` returned, typed as such. The steps do not show what was saved. A
saved `undefined` is a saved value: `restore(undefined)` is called for it. If `save` or
`restore` throws, its error surfaces as uncaught and the step goes on, with nothing saved. What
`restore` emits while it runs (a selection kept in the document) is not recorded; an edit that a
binding flushes later, once an action that called `undo()` ends, is.

### Listening

```ts
const unsubscribe = undo.subscribe(() => {
  undoButton.disabled = !undo.canUndo
  redoButton.disabled = !undo.canRedo
})

undo.subscribeFailure((failure) => {
  if (!failure.restored) {
    toast(`Your ${failure.direction} could not be applied (${failure.reason})`)
  }
})

undo.clearUndoStack()
undo.clearRedoStack()
undo.dispose() // stops recording and empties the stacks
```

`subscribe` is called when the stacks change, when the state of the document does and when its
read-only permission does, since those can change `canUndo` and `canRedo`: once for each edit,
undo, redo or batch of the log, after the document has shown its new state, so what a listener
reads agrees with it. A listener that
throws, of either kind, does not stop the others or break the document: its error surfaces as
uncaught.

A listener of the document that edits while an undo or a redo is being emitted records its edit
as a step of its own, as any edit does: after a redo it goes above it, and after an undo it
empties the redo stack, the undo included. A listener that only keeps derived data up to date
can emit within `withoutUndo`.

`subscribeFailure` hears an undo or a redo that was applied and then turned out to have no effect,
mostly with edits the log had not decided yet (next section). It is called once the document has
shown the state with the failed one in it, so what it reads and edits is what the document shows,
and an undo and the redo of it that fail together are told one after the other. The undo of a
decided edit fails only if the log rejects it (somebody changed what it undoes first), or if it
turns out to change nothing where the log puts it (`"conflict"`). The step it inverted goes back
to its stack if it can: `restored` is `true` only if the step is on its stack after that
(`false` if it was gone, or if `maxSteps` pushed it out at once). `step` is that step's snapshot,
the same object the stacks show while its txs do not change. `reason` is:

| Reason | What happened |
| --- | --- |
| `"conflict"` | When the log decided the edit, or the undo itself, something else had changed what the undo undoes |
| `"tooLarge"` | The undo grew larger than an entry may be |
| `"rejected"` | The log rejected the undo, or the validator refused it where it was placed when the edit it undoes was decided |
| `"originalFailed"` | The edit it undoes was rejected or discarded, or failed itself, or changed nothing once decided, or what became of it cannot be known (a head covered it before this client heard): it may be in the document |

One document has one manager: a second `createUndoManager` throws a `TypeError` until the first
one is disposed.

`dispose()` takes effect at once: the stacks are empty, the `withoutUndo` function no longer
finds it, and a new manager can be made and used right away. An undo or redo made before the log decided what
it undoes still gets its final operations when it does (next section), as if nothing had been
disposed of; if it fails, nobody is told.

## Undoing what the log has not decided yet

Offline, or before the server answers, an edit is only in the outbox, and an undo of it goes
behind it. The undo appears at once in `getState()`, as any edit does. Then:

1. **Its operations are written again** each time the outbox is applied again on top of new
   entries of the log, from what the edit does by then.
2. **It is not sent until the edit is decided.** A send stops before it. When the log decides
   the edit, the undo is written one last time, on what the edit did in the log, and goes out.
3. If somebody changed the same thing between the two, the undo has no effect, its step goes
   back to the stack, and `subscribeFailure` tells. The same if its final operations are larger
   than an entry may be (`"tooLarge"`): it is sent with none, and the edits behind it still go.
4. If the edit is rejected, its undo is sent with no operations and fails too, and so does a
   redo of that undo, and so on: none of them leaves a step behind.

A redo made before the log decided the edit keeps the `expect`s the edit itself began with (its
own guards), not those its undo added, so a redo of an edit that expects what it wrote itself
still applies.

```txt
title = "B". Ana, offline, changes it to "B2" and undoes it (she sees "B").
Luis, in the meantime, changes it to "Luis".

Ana reconnects:
  she reads the log      -> she sees "Luis"; her edit applies on top; her undo is written again
  her edit is sent       -> the server orders it: "Luis" -> "B2"
  it is decided          -> her undo is written: if the title is "B2", set it back to "Luis"
  her undo is sent       -> title = "Luis"
```

Without the stop, Ana's undo would set "B" and Luis's edit would be lost, with every tx
accepted.

## How an edit is undone

What an undo writes, and when a step is skipped. A document knows, for each applied tx, the
operations that take the state back to before it (the `inverseOps` that
[`applyTx`](./14-mobx.md#applytx-validating-with-your-own-state-engine) gets). Used a while
later as an undo they go wrong, because most of them name things by position:

```txt
tasks = [ { id: "a", title: "A" }, { id: "b", title: "B" } ]

Ana changes the title of "b" to "B2".   inverseOps: set title = "B" at position 1
Luis inserts { id: "x" } at position 0.

tasks = [ x, a, b(B2) ]

Ana's undo with those inverseOps: set title = "B" at position 1
tasks = [ x, a(title: "B"), b(B2) ]     <- breaks "a" and does not undo "b"
```

The manager keeps facts instead (the value before, the keys, the neighbours of an item) and
writes the undo from them when it is used, with guards, as one tx:

- An edit made by key (`keyedList`, an object by id) is undone by key: Luis's insert does not
  get in the way. That includes an item added at the end or at the start with `keyedList`'s
  `push` and `unshift`: their splice says the key field of its items (`keyField`), so the undo
  takes out that item by its key wherever it is by then.
- A move by key is undone only if the item is still where the move left it (between the same
  neighbours, of those still there). It goes back after its old left neighbour, or before its
  old right one if the left one is gone.
- A change of the key an item is named by (an id rename) is undone on the item by its new key,
  only while no other item has either key: an undo never leaves two items with the same key. If
  another item has the old key, the step waits until no item has it (unless the same edit also
  changed that item: then it never applies). If another item had the new key in the state the
  edit left, the step cannot be undone. Some rarer cases are skipped too: a new key that two items
  have, a key set to null and then fixed in the same tx, an edit that also removes or edits the
  other item with the old key. A `delete`, `text` or `add` of the field an item is named by is
  never undone: by then another item may have the key it would go back to.
- Undo by key needs keys that are unique and stable. If another client puts in an item with the
  key of one of yours, the undo of your insert may take out theirs: a key reaches the first item
  that has it.
- An edit made by position is undone only if the list is as it was: the undo carries an
  `expect` of the item, or of the whole list. Otherwise it is a conflict and the step is skipped.
  Emit by key when other users insert into or move the same list
  ([Positions and keys](./03-editing.md#positions-and-keys)).
- A value is undone only if it is still the one the edit left (`expect`). If somebody changed it
  since, the undo would overwrite their edit, so the step is skipped. A guard that an earlier one
  of the same undo already proves is left out, so a group of many edits of one item by position
  guards the item once.
- A step with several operations is undone whole or not at all, also when somebody already undid
  part of it: a property the step added with an object or a list is taken out only while it is
  there (`expectPresent`), and a string or number added to a set (`addToSet`) is taken out only
  while it is there, or put back (`deleteFromSet`) only while it is not. Other values in a set
  are not guarded.
- An `add` is undone with an `add` of the opposite amount, so that others' adds made meanwhile
  are kept. Where that would not give the exact value back (fractions), and the value is still
  the one the edit left, it is set back instead.

## With mobx-keystone

The binding emits edits of models with an id by that id, not by position: a list of todos is
edited as `["todos", { id: "t7" }]`. A model added at the end of a list is inserted at `"end"`,
one added first (or into an empty list) at 0, and one added in the middle after the model before
it; all of them say the key field of the model (`keyField`). So an append gets in even if another
client removed the last model meanwhile, and an undo lands on its model, by its id, after another
client inserted or moved in the same list.

```ts
import { stateSyncLogMobxKeystoneLoader } from "mobx-keystone-state-sync-log"
import { createUndoManager } from "state-sync-log/undo"

const { root, doc } = await stateSyncLogMobxKeystoneLoader({ connection, rootType: TodoList }).load()
const undo = createUndoManager(doc)

root.add("buy bread") // one root action is one step
undo.undo()
```

Use this manager, not mobx-keystone's `undoMiddleware`: the middleware undoes the tree by
position and records what other clients do. The changes the binding makes to the tree when txs
arrive are not recorded.

## Limits

- **A reload or another tab.** An edit and its undo, both offline and saved in the local copy,
  are sent by the next session, or by another tab, as they were last written. Nothing writes the
  undo again there: an edit of somebody else on the same thing, ordered before the edit, can be
  lost. The replicas still agree.
- **Everything is sent.** An edit undone offline still reaches the server and stays in the log.
  The others see the edit at least one round trip before its undo.
- **A full outbox.** Each undo and redo is a tx in the outbox: offline, `undo()` can throw
  `"outboxFull"`.
- **Chains.** An undo-redo-undo chain made offline goes out one link per round trip, and the
  edits made after it wait behind. Undoing several steps in a row does not: the edits go in one
  send and their undos in the next.
- **Edits made after an undo** that changes when it is written again can fail, or land
  elsewhere, as any pending tx on a base that changed.
- **Value guards.** If a value changes and comes back to the same one between an edit and its
  undo, the guard passes.
- **Moves.** No operation says where an item must be, so the guard of a move's undo (the item
  is still where the move left it) is checked when the undo is written. A move of the same item
  by another client that the log orders before the undo, after this client last read the log,
  is not seen: the undo puts the item back over it.
- **Sets.** The undo of a `deleteFromSet` adds the value back at the end of the list. Only
  strings and numbers in a set are guarded.
- **New properties and inserted items.** A property the edit added with an object or a list, or
  an item it inserted by key, is undone by deleting it, even if others edited inside it since;
  the redo puts it back as it was when it was deleted, with their edits, if nobody added it
  again. A property added with a plain value is undone only if it still has that value.
