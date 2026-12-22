# 14. MobX and mobx-keystone

[Index](./README.md) · Previous: [Ephemeral state](./13-ephemeral-state.md) · Next: [React and Vite](./15-react.md)

## Overview

A `StateSyncLogDoc` is an immutable store with `getState` and `subscribe`, so it works as it is
with anything that takes one ([React](./15-react.md) has its own hooks). Two packages go
further for MobX:

| | [`mobx-state-sync-log`](../packages/mobx-state-sync-log) | [`mobx-keystone-state-sync-log`](../packages/mobx-keystone-state-sync-log) |
| --- | --- | --- |
| What you get | The state of the document, observable | A tree of mobx-keystone models kept in step with the document |
| Direction | One way: document to MobX | Both ways |
| You edit with | `update` | Model actions |
| Rules are written | Over the JSON (`validate`) | Over the JSON, or with the models |
| Copies of the state | None | The tree is a second copy |
| Choose it when | You want fine-grained reactions and plain data | You want models, computeds, actions and references |

The boundary is the same in both: the document stays the owner of the state and of the decision
of what is valid. The packages only read it and, in the keystone case, emit to it.

## With plain React

React needs none of these packages: [React and Vite](./15-react.md) has the hooks, which render
a component again only for what it read. With MobX, components wrapped in `observer`
(mobx-react-lite) that read `board.state` do the same.

## The MobX mirror

### `createStateSyncLogObservable(doc): { state, status, dispose }`

```ts
import { autorun } from "mobx"
import { createStateSyncLogObservable, snapshotOf } from "mobx-state-sync-log"

const board = createStateSyncLogObservable(doc)

const task = board.state.tasks[0]
autorun(() => console.log(task.title)) // runs again only when that title changes

update(() => {
  draft(doc).tasks[0].title = "Write the docs" // the autorun runs
})
update(() => {
  draft(doc).tasks[0].status = "done" // it does not
})

board.status.pendingTxs // doc.getStatus(), observable
board.dispose() // stop following the document
```

- `board.state` is not a copy. Reads go to the immutable state of the document and are reported
  to MobX; each change of the document reports only what changed, in one batch.
- It is read-only: writing to it throws. Edits go through `update`.
- An object keeps its identity (`===`) while it is in the document, also when a list shifts it,
  a `move` takes it to another position (edited or not), or `sortList` or `reverse` reorder its
  list. `sort(compare)`, which sends copies of the items, or an item taken out of one list and
  inserted in another, put back another object.

### `snapshotOf(value)` and `isStateSyncLogObservable(value)`

```ts
snapshotOf(task) // the immutable task, as doc.getState() has it. Costs nothing, observes nothing
isStateSyncLogObservable(task) // true
```

MobX's own `toJS` and `isObservable` do not know about the mirror: use these.

More in the [package README](../packages/mobx-state-sync-log/README.md).

## The mobx-keystone binding

### `stateSyncLogMobxKeystoneLoader(options): StateSyncLogMobxKeystoneLoader<Root>`

```ts
import { Model, model, modelAction, prop } from "mobx-keystone"
import { stateSyncLogMobxKeystoneLoader } from "mobx-keystone-state-sync-log"
import { failValidation } from "state-sync-log"

@model("app/Todo")
class Todo extends Model({ text: prop<string>(), done: prop(false) }) {}

@model("app/TodoList")
class TodoList extends Model({ todos: prop<Todo[]>(() => []) }) {
  @modelAction
  add(text: string) {
    this.todos.push(new Todo({ text }))
  }
}

const loader = stateSyncLogMobxKeystoneLoader({
  connection, // and the other options of StateSyncLogDoc.loader
  rootType: TodoList,
  // rules written with the models: like any validator, they reject by throwing
  validateTree: (list) => {
    if (list.todos.length > 100) {
      failValidation("at most 100 todos")
    }
  },
  onLocalChangeRejected: (error) => console.warn("undone:", error),
})
// what is subscribed here also hears what happens while it loads
loader.subscribeStatus((status) => console.log(status.connection))
const { root, doc } = await loader.load()

root.add("buy bread") // one root action is one transaction

loader.dispose() // stops following and disposes of the document (or ends the load)
```

The loader is that of `StateSyncLogDoc.loader` ([Reading the state](./02-reading-state.md)):
`subscribe`, `subscribeStatus`, `subscribeTxRejected`, `subscribeFault` and `getStatus` work before
it loads, and `load()` gives `{ doc, root, status, dispose }`, the same promise when called again.

`status` is `getStatus()` as something MobX observes, on the loader (also while it loads) and
on what `load()` gives:

```ts
autorun(() => console.log(loader.status.connection)) // "catchingUp", then "live"
```

- **Tree to document**: the changes of a root action are emitted as one transaction when the
  action ends. If the document refuses it, the tree goes back before any reaction runs.
- **Models by id**: a change inside a model of a list that has an id names it by its id, not by
  its position (`["todos", { id: "t7" }]`). A model added at the end of a list is inserted at
  `"end"`, one added first (or into an empty list) at 0, and one added in the middle after the
  model before it; each insert says the key field of the models (`keyField`), so its undo takes
  them out by id. Edits of two clients to the same list, and undos, land on the model they meant.
- **Document to tree**: what arrives is applied to the tree in one MobX action per batch. Model
  instances are kept, also through a `move`, a `sortList` or a `reverse`.

Where the rules live. Either one goes where `validate` goes in a plain document, next to
`version` and `migrations` ([Versions and migrations](./09-versions.md)):

| | `validateSnapshot` | `validateTree` |
| --- | --- | --- |
| Rules are written | As a function over the JSON | With models, computeds and keystone types |
| Rule of thumb | Other clients do not use mobx-keystone | Every client uses the same models |

`validateTree` must read only props and values computed from props, and prop defaults must be
constants: the decision has to be the same on every client.

Undo and redo: `createUndoManager(doc)` of `state-sync-log/undo`
([Undo and redo](./12-undo.md#with-mobx-keystone)), not mobx-keystone's `undoMiddleware`. The
changes the binding makes to the tree for txs that arrive are not recorded.

More in the [package README](../packages/mobx-keystone-state-sync-log/README.md).

<a id="applytx"></a>

## `applyTx`: validating with your own state engine

The keystone binding is built on `applyTx`, an option of the schema that replaces `validate`. It is
for whoever keeps a mirror of the state in another engine and wants the mirror to decide.

```ts
type StateSyncLogApplyTx<State> = {
  /** The mirror must end up exactly in this state. Called on load and whenever the state jumps. */
  reset(state: State): void

  /** Wraps every revert and apply of one batch. Must call `run` once, synchronously. */
  batch?(run: () => void): void

  /**
   * Applies a transaction to the mirror and decides whether it is valid, as a validator does:
   * it returns if it is, and rejects by throwing (failValidation). When it rejects, the mirror
   * must be left as it was.
   */
  apply(
    ops: readonly StateSyncLogResolvedOp[],
    context: {
      previous: State
      candidate: State
      inverseOps: readonly StateSyncLogResolvedOp[] // undo `ops`
      txOps: readonly StateSyncLogOp[] // what the author wrote
      source: "local" | "remote"
    }
  ): void

  /** Undoes a transaction the mirror had accepted: it is in `candidate` and must end in `previous`. */
  revert(inverseOps: readonly StateSyncLogResolvedOp[], context: { previous: State; candidate: State }): void
}
```

A mirror that keeps the tasks in a `Map` by id, and rejects duplicates:

```ts
const tasksById = new Map<string, Task>()
const fill = (board: Board) => {
  tasksById.clear()
  for (const task of board.tasks) tasksById.set(task.id, task)
}

const doc = await StateSyncLogDoc.load<Board>({
  connection,
  applyTx: {
    reset: fill,
    apply(_ops, { candidate }) {
      if (new Set(candidate.tasks.map((task) => task.id)).size !== candidate.tasks.length) {
        failValidation("two tasks with the same id")
      }
      fill(candidate) // a real mirror applies `_ops` instead of starting over
    },
    revert(_inverseOps, { previous }) {
      fill(previous)
    },
  },
})
```

The boundary between the document and the mirror:

- **The document still owns the JSON** and applies the operations itself. The mirror only
  accepts or vetoes. A transaction whose operations fail against the JSON never reaches it.
- **The mirror gets resolved operations**: positional `set`, `delete` and `splice` only. A
  [`text`](./03-editing.md#editing-a-text) edit arrives as the `set` of the whole new string.
- **Order within a batch**: `revert` for each pending edit of this client that the mirror was
  applied, last first; `apply` for each transaction received; `apply` again for the pending
  ones that are still alive. All inside `batch`, and before `subscribe` listeners are called.
  An edit that is not shown ([`hiddenTxs`](./02-reading-state.md#hiddentxs-is-there-saved-work-that-is-not-shown-yet))
  is neither applied nor reverted until it is shown.
- **No `emit` from inside these functions.** What the mirror wants to write back, it emits from
  a `subscribe` listener.
- **The decision must depend only on `previous`, `candidate` and the operations**, as with
  `validate`. A mirror with state of its own that is not in the JSON breaks that.
- **`previous` and `candidate` are read-only, and may hold views.** While a batch is replayed,
  an object with a thousand keys or more (a flat map of cards by id) is not copied for every
  transaction: the mirror gets a view that reads exactly as the object does. Within a batch the
  `candidate` of a transaction is the `previous` of the next one, and what a transaction did not
  write is `===` on both sides. To keep a state, or to compare it with `getState()` or with a
  state of another batch, take [`plainStateOf`](./04-validation.md#plainstateofvalue) of it.
