# mobx-keystone-state-sync-log

Keeps a [mobx-keystone](https://mobx-keystone.js.org) model tree in step with a
[state-sync-log](../../README.md) document. The JSON of the document is the snapshot of the tree.

```ts
import { stateSyncLogMobxKeystoneLoader } from "mobx-keystone-state-sync-log"
import { failValidation } from "state-sync-log"

const loader = stateSyncLogMobxKeystoneLoader({
  connection, // any StateSyncLogConnection; the other options of StateSyncLogDoc.loader work too
  rootType: TodoList, // a mobx-keystone model with a `todos` list and an `add` action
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

root.add("buy bread") // one root action is one tx

loader.dispose() // stops following and disposes of the document (or ends the load)
```

Besides `rootType`, `onLocalChangeRejected` and the options of `StateSyncLogDoc.loader`, it takes
the schema of a document (`version`, `migrations`) with the rules as `validateSnapshot` or
`validateTree`, one of the two. `load()` gives `{ doc, root, status, dispose }`, the same promise
when called again. `status` is `getStatus()` as something MobX observes, on the loader (also
while it loads) and on what `load()` gives.

| Direction | How |
| --- | --- |
| Tree to document | Every change of a root action is collected (`onDeepChange`, which tells splices apart) and emitted as one tx when the action ends, still inside it. If the document refuses it, the tree goes back before any reaction runs and `onLocalChangeRejected` is called |
| Models by id | A change inside a model of a list that has an id (`idProp`) names it by its id, not by its position: `["todos", { id: "t7" }]`. A removal names each model by its id. A model added at the end of a list is inserted at `"end"`, one added first (or into an empty list) at 0, and one added in the middle after the model before it; each insert says the key field of the models (`keyField`), so its undo takes them out by id. So edits of two clients to the same list, and undos, land on the model they meant |
| Document to tree | The ops that arrive are applied to the tree in one MobX action per batch. Models keep their instances, through a `move`, a `sortList` or a `reverse` too, including those of txs of this client that are undone and applied again |
| What only the tree has | A prop default, what `onInit` fills in, or what a listener of yours changes while a received change is applied: the difference with the JSON is emitted once |
| Listeners that change the tree | A change made from inside a listener of another change (`isReentrant`) cannot be replayed as ops, so that tx is computed by comparing the tree with the document |

Who decides whether a tx is valid:

| | `validateSnapshot` | `validateTree` |
| --- | --- | --- |
| Rules are written | As a function over the JSON | With models, computeds and keystone types |
| A tx that does not fit the model types | Is already accepted; the tree cannot hold it | Is rejected |
| Rule of thumb | Other clients do not use mobx-keystone | Every client uses the same models |

`validateTree` must read only props and values computed from props, and prop defaults must be
constants: every client has to reach the same decision for the same tx.

Undo and redo: use `createUndoManager(doc)` of `state-sync-log/undo`
([Undo and redo](../../docs/12-undo.md)), not mobx-keystone's `undoMiddleware`, which undoes the
tree by position and records the changes of other clients too. The changes the binding makes to
the tree for txs that arrive are not recorded.

```ts
import { createUndoManager } from "state-sync-log/undo"

const { root, doc } = await loader.load()
const undo = createUndoManager(doc)
root.add("buy bread")
undo.undo()
```

Changes made outside the actions of the tree (`runUnprotected`, the steps of a flow, an action of
another tree) are emitted too, when the snapshot changes. If the models cannot hold a state the
document accepted (only possible with `validateSnapshot`), the error surfaces as uncaught and the
tree is brought back with the next change.

More, with the models of the example above and `applyTx`:
[MobX and mobx-keystone](../../docs/14-mobx.md#the-mobx-keystone-binding).
