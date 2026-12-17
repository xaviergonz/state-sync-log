# mobx-state-sync-log

The state of a [state-sync-log](../../README.md) document as something
[MobX](https://mobx.js.org) can observe, without a second copy of it. One way: the document
changes, reactions run, and you keep editing through `update`.

```ts
import { autorun } from "mobx"
import { createStateSyncLogObservable, snapshotOf } from "mobx-state-sync-log"
import { draft, StateSyncLogDoc, update } from "state-sync-log"

const doc = await StateSyncLogDoc.load<Board>({ connection, validate })
const board = createStateSyncLogObservable(doc)

// runs again only when the title of that task changes, whoever changes it
const task = board.state.tasks[0]
autorun(() => console.log(task.title))

update(() => {
  draft(doc).tasks[0].title = "Write the docs" // shows up in board.state at once
})

snapshotOf(task) // the immutable task, as doc.getState() has it
board.status.pendingTxs // doc.getStatus(), observable
board.dispose() // stop following the document
```

With React, components wrapped in `observer` (mobx-react-lite) that read `board.state` render
again only for what they read.

| | |
| --- | --- |
| No copy | `board.state` reads straight from the immutable state of the document and tells MobX what was read. What it keeps of its own is a small node for each object or list that has been read, and an atom for each key that a reaction is reading right now |
| One batch per change | A local `update`, a batch that arrives or an edit of yours that the log rejects: reactions run once, after the whole change, and never see half a transaction |
| Only what changed | A reaction runs again when a key it read has another value, when the keys of an object it listed change, or when a list it read changes. An edit inside `tasks[3]` does not count as a change of `tasks` |
| Identity | An object or list is the same `===` value while it is in the document, also when a `splice` shifts it, a `move` takes it to another position edited or not, or `sortList` or `reverse` reorder its list (not through `sort(compare)`, which sends copies, nor when it is taken out of one list and inserted in another). One that is replaced (`draft.settings = {...}`) is another, and the old one keeps showing what it had |
| When the state jumps | After being offline past a commit there are no operations to follow. The new state is compared with the old one, skipping every subtree that is the same immutable object, and lists are matched position by position |
| Read only | Writing to `board.state` throws. It reads as plain data: `Array.isArray`, `Object.keys`, spread, `JSON.stringify` and the array methods that do not write all work |
| `snapshotOf(x)` | The immutable object behind any part of the state, for whatever wants plain data (a worker, `structuredClone`, a memoized selector). It costs nothing and observes nothing |
| `isStateSyncLogObservable(x)` | Whether `x` comes from a `board.state`. MobX's own `isObservable` and `toJS` do not know about it: use `snapshotOf` where you would use `toJS` |

As a MobX array, a list is one observable: a reaction that reads `tasks[0]` runs again when any
position of `tasks` is replaced, inserted or removed. Keep a reference to the object
(`const task = tasks[0]`) or use one `observer` component per item to react to that item alone.

More: [MobX and mobx-keystone](../../docs/14-mobx.md#the-mobx-mirror).
