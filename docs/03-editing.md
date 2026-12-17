# 3. Editing

[Index](./README.md) · Previous: [Reading the state](./02-reading-state.md) · Next: [Validation](./04-validation.md)

## Overview

Every edit is a **transaction**: a list of operations that is applied whole or not at all. The
names of the API shorten it to **tx** (`StateSyncLogTx`, `pendingTxs`, `subscribeTxRejected`).
There are two ways to make one:

| Call | You give it | Use it for |
| --- | --- | --- |
| `update(recipe)` | A function that mutates drafts it asks for with `draft` | Almost everything |
| `doc.emit(ops)` | The operations | Code that already has operations, or needs one the draft cannot express |

Both are synchronous, apply the edit to `getState()` before returning, and throw if the
edit cannot be applied or breaks the rules **here**. What happens afterwards, when the log
orders it, is in [The life of an edit](./05-life-of-an-edit.md).

This page is long, and most of it is reference. For a first read:

1. [`update`](#updaterecipe---void-statesynclogtx--null), just below.
2. [Choosing a shape for a collection](#choosing-a-shape-for-a-collection): the one decision
   to make early, because it says what happens when two users edit the same collection.
3. [When an edit throws](#when-an-edit-throws).

The rest is one section per helper, to read when it is needed:

| To | Use |
| --- | --- |
| Ask whether an edit would go through, without making it | [`check`](#checkrecipe---void-statesynclogerror--null) |
| Save a whole form or a whole state, sending only what differs | [`reconcile`](#reconciledraft-t-target-t-boolean), [`replace`](#replacedraft-t-target-t-void) |
| Add, remove, move and edit items by their id | [`orderedMap`](#an-object-by-id-with-an-order), [`keyedList`](#positions-and-keys) |
| Keep a list of values with no duplicates | [`setList`](#lists-as-sets) |
| Sort a list | [`sortList`](#sorting-a-list) |
| Reject an edit if what it was based on changed meanwhile | [`expectUnchanged`, `expectMissing`, `expectPresent`](#tying-an-edit-to-what-you-saw) |
| Count, or set only on a condition, without rejecting anybody | [`increment`, `setIfMissing`, `setIf`](#counting-and-setting-on-a-condition) |
| Edit a long text | [`editText`](#editing-a-text) |
| Write operations by hand | [`doc.emit`](#docemitops-readonly-statesynclogop-statesynclogtx), [Operations](#operations) |

## Making transactions

### `update(recipe: () => void): StateSyncLogTx | null`

The recipe asks for a mutable draft of the state with `draft(doc)` and changes it. What it does
is recorded and emitted as one transaction of that document.

```ts
import { draft, update } from "state-sync-log"
```

```ts
const tx = update(() => {
  const board = draft(doc)
  board.tasks[0].status = "doing"
  board.tasks.push({ id: "t3", title: "Review", status: "todo" })
  board.settings.theme = "dark"
}) // one transaction with three operations; listeners are called once
```

It returns the transaction (its `id`, its `decision`, and `whenDecided()` to wait for it), or `null`
if the recipe changed nothing:

```ts
update(() => {
  draft(doc).settings.theme = "dark" // it already was
}) // null: nothing is sent, nobody is notified
```

A draft is only valid inside its recipe, and `draft` only works inside one. Array methods work
(`push`, `splice`, `sort`...), and so does assigning objects and arrays. The few things a recipe
cannot write, and what `sort` sends, are in
[What a recipe can and cannot write](#what-a-recipe-can-and-cannot-write).

What is assigned or inserted is **copied** into the state at that moment. To keep editing it in
the same recipe, read it back from the draft:

```ts
update(() => {
  const board = draft(doc)
  const task: Task = { id: "t4", title: "Deploy", status: "todo" }
  board.tasks.push(task)

  board.tasks[board.tasks.length - 1].status = "doing" // recorded
  task.title = "ignored" // changes the object of the caller, not the board
})
```

**Throws**, and then nothing changed and nothing was sent:

- A `StateSyncLogError` when the edit cannot be made here: `"validation"` if the result breaks
  the rules, `"readOnly"`, `"stopped"`, and the rest of the table in
  [When an edit throws](#when-an-edit-throws).
- Whatever the recipe itself throws. It is not caught or wrapped, and what the recipe did before
  throwing is discarded.
- A `TypeError` if the recipe asks for drafts of two documents
  ([below](#drafttarget-and-drafttargets)), or if it returns a promise: a recipe is
  synchronous, and what an `async` one would do after an `await` could not be recorded. That
  one emits nothing, and its type does not compile.

`update` does **not** throw for what happens later, when the log orders the edit after somebody
else's and it no longer fits. That arrives through `subscribeTxRejected` and `tx.whenDecided()`
([The life of an edit](./05-life-of-an-edit.md)).

### `doc.emit(ops: readonly StateSyncLogOp[]): StateSyncLogTx`

The low-level call: one transaction made of the operations given, as they are. `update` is built
on it: it works out a list of operations from what the recipe did and calls `emit` with it. Everything said about a
transaction is said about an `emit`: it is applied here first, checked against the rules, and
throws the same errors.

```ts
update(() => {
  draft(doc).tasks[0].status = "done"
})
// is exactly
doc.emit([{ kind: "set", path: ["tasks", 0], key: "status", value: "done" }])
```

Use it when the operations already exist (they come from another tool, an import, a
[binding](./14-mobx.md)), or to write by hand one that a recipe cannot produce. Most of the
kinds, in one transaction (all of them are in [Operations](#operations)):

```ts
doc.emit([
  { kind: "set", path: ["tasks", 0], key: "status", value: "done" },
  { kind: "delete", path: ["settings"], key: "theme" },
  { kind: "splice", path: ["tasks"], index: 1, deleteCount: 1, inserts: [] },
  { kind: "addToSet", path: ["tags"], value: "urgent" },
  { kind: "deleteFromSet", path: ["tags"], value: "old" },
  { kind: "expect", path: ["tasks", 0, "id"], value: "t1" },
  { kind: "move", path: ["tasks"], from: 2, to: 0 },
  { kind: "setIf", path: ["settings"], key: "theme", if: "missing", value: "dark" },
  { kind: "add", path: ["stats"], key: "views", by: 1 },
  // edits of the title made on the one this client has: textGuard is the hash of a text
  {
    kind: "text",
    path: ["tasks", 0],
    key: "title",
    edits: [{ at: 0, del: 0, insert: "Re: " }],
    guard: textGuard(doc.getState().tasks[0].title),
  },
])
```

### `check(recipe: () => void): StateSyncLogError | null`

Asks without doing: the error `update` would throw right now for the same recipe, or `null` if
the edit would go through. Nothing changes and nothing is sent.

```ts
import { check, draft, update } from "state-sync-log"

const moveToDoing = () => {
  draft(doc).tasks[0].status = "doing"
}

const refused = check(moveToDoing)
button.disabled = refused !== null
button.title = refused?.message ?? "" // "at most 3 tasks in doing"

button.onclick = () => update(moveToDoing)
```

The answer is about the state the document has at that moment, so ask again when it changes:

```ts
const refresh = () => {
  button.disabled = check(moveToDoing) !== null
}
refresh()
doc.subscribe(refresh) // the state changed
doc.subscribeStatus(refresh) // it became read-only, or stopped
```

- Any of the codes of [When an edit throws](#when-an-edit-throws) can come back, not only
  `"validation"`: a read-only client gets `"readOnly"` for every edit that changes something.
- `null` says the edit fits what this client sees. It can still be rejected later, when the
  log orders it ([The life of an edit](./05-life-of-an-edit.md)).
- What is not a `StateSyncLogError` is thrown, as `update` would: an error of the recipe, or a
  bug in the rules.
- It costs what the edit costs, every time: the recipe runs and the result is validated.
  Nothing is remembered between calls. Inside a [`computed`](./02-reading-state.md) of the
  document the answer is kept until the state changes.

`doc.check(ops)` is the same question for operations, as `doc.emit(ops)` is `update` for them.

### `draft(target)` and `draft(targets)`

Inside a recipe, the draft of a document, or of what a
[lens](./02-reading-state.md#lensdoc-locate-statesyncloglens) is on. With a list, one draft for each.

```ts
import { check, draft, lens, update } from "state-sync-log"

// in this example the board has { moves: number; tasksById: Record<string, Task> },
// and a task has a position
const task = lens(doc, (board) => board.tasksById[id])
const other = lens(doc, (board) => board.tasksById[otherId])

// a component that has the lens and not the document
update(() => {
  draft(task).status = "done"
})

// several, with the document among them or not: one transaction
update(() => {
  const [board, a, b] = draft([doc, task, other])
  board.moves++
  b.position = a.position
  a.position = 0
})

const allowed = check(() => {
  draft(task).status = "done"
}) === null
```

What a lens is on is found when `draft` is called, in the draft **as the recipe has left it**.
So a lens works for what the recipe itself made or moved, and asking again gives what is there
then:

```ts
const first = lens(doc, (board) => board.tasks[0])

update(() => {
  const board = draft(doc)
  draft(first).title = "was first"
  board.tasks.reverse()
  draft(first).title = "is first now" // another task
})
```

Reading the lens (`first()`) or `doc.getState()` inside the recipe gives the state as it was
before the recipe: only drafts see its changes.

| | |
| --- | --- |
| What the lens is on is not there | `draft` throws a `StateSyncLogError` with the code `"opError"`: `update` throws it, `check` gives it. Nothing is applied |
| Two lenses on the same object | The same draft |
| Drafts of two documents in one recipe | A `TypeError`: a transaction is of one document, the first one a draft was asked of |
| `draft` outside a recipe | A `TypeError` |
| A recipe that asks for no draft | No transaction: `update` returns `null` |

### `reconcile(draft: T, target: T): boolean`

Used inside a recipe. Makes the object or list behind `draft` equal to `target`, recording only
what differs. Returns whether anything changed.

```ts
import { draft, reconcile, update } from "state-sync-log"

// a settings form that edits a copy and saves it whole
update(() => {
  reconcile(draft(doc).settings, formValues)
})
```

Compare with assigning, when two users save at the same time:

| Alice saves the form having changed only `theme`; Bob's change of `lang` has not reached her yet | Operations of Alice | Result |
| --- | --- | --- |
| `board.settings = formValues` | `set settings` (the whole object) | Bob's `lang` is overwritten with the old one |
| `reconcile(board.settings, formValues)` | `set settings.theme` | Both changes stay |

The comparison is with what this client has **now**. If Bob's change had already arrived while
the form was open, `formValues` still holds the old `lang`, and that is a difference too: it is
written back. A form that stays open for long should refresh the fields the user has not
touched, or save only those it has.

It can be mixed with any other edit in the same recipe, and it works on the root too, to go to
a whole state (an import, undo to a saved state):

```ts
update(() => {
  reconcile(draft(doc), savedBoard) // tasks and settings that are equal keep their identity
})
```

### `replace(draft: T, target: T): void`

Used inside a recipe. The opposite of `reconcile`: makes the object or list behind `draft`
equal to `target` by writing it whole, whatever it had.

```ts
import { draft, replace, update } from "state-sync-log"

// going back to a backup: what anybody is changing right now must not survive
update(() => {
  replace(draft(doc), backup)
})
```

| To go to a whole state | Operations | An edit of somebody else that has not arrived yet |
| --- | --- | --- |
| `reconcile(board, target)` | Only what differs | Stays, if it is on something that did not differ |
| `replace(board, target)` | `set` of every property of the root, `delete` of those `target` does not have | Is overwritten |

- For anything but the root, assigning does the same: `board.settings = target`. The root
  cannot be assigned, which is what `replace` is for. On a list it removes every item and
  inserts those of `target`.
- The transaction carries the whole state, so it is as large as the state
  ([`"tooLarge"`](./10-errors.md) applies), and every rule runs again for it.
- It is an edit like any other: it goes through the log and the rules, and what is ordered
  after it applies on top. A property that somebody adds to the root at the same time, and
  that neither state has, is not removed.

## Operations

```ts
type StateSyncLogOp =
  | { kind: "set"; path: StateSyncLogOpPath; key: string | number; value: StateSyncLogJSONValue }
  | { kind: "delete"; path: StateSyncLogOpPath; key: string }
  | { kind: "splice"; path: StateSyncLogOpPath; index: StateSyncLogSpliceIndex; deleteCount: number; inserts: StateSyncLogJSONValue[]; keyField?: string }
  | { kind: "addToSet"; path: StateSyncLogOpPath; value: StateSyncLogJSONValue }
  | { kind: "deleteFromSet"; path: StateSyncLogOpPath; value: StateSyncLogJSONValue }
  | { kind: "expect"; path: StateSyncLogOpPath; value: StateSyncLogJSONValue }
  | { kind: "expectMissing"; path: StateSyncLogOpPath; key: string | StateSyncLogItemKey }
  | { kind: "expectPresent"; path: StateSyncLogOpPath; key: string | StateSyncLogItemKey }
  | { kind: "move"; path: StateSyncLogOpPath; from: number | StateSyncLogItemKey; to: StateSyncLogSpliceIndex }
  | { kind: "setIf"; path: StateSyncLogOpPath; key: string | number; if: StateSyncLogSetIfCondition; value: StateSyncLogJSONValue }
  | { kind: "add"; path: StateSyncLogOpPath; key: string | number; by: number }
  | { kind: "sort"; path: StateSyncLogOpPath; by: readonly StateSyncLogSortKey[] }
  | { kind: "reverse"; path: StateSyncLogOpPath }
  | { kind: "text"; path: StateSyncLogOpPath; key: string | number; edits: StateSyncLogTextEdit[]; guard: string }

type StateSyncLogTextEdit = { at: number; del: number; insert: string } // UTF-16 code units

type StateSyncLogSortKey = {
  path: readonly string[] // inside each item, positions as "0"; [] is the item itself
  order?: "asc" | "desc"
  caseInsensitive?: boolean
}
```

`path` leads to the object or array the operation works on.

`keyField` of a `splice` says which property is the key of the items it inserts. Applying the
splice ignores it; [undo](./12-undo.md) uses it to take those items out by key when the index
is a position or `"end"`. `keyedList`'s `push` and `unshift` write it. It is a key like any
other: `__proto__`, or one longer than 4096 characters, throws `"invalidValue"`; `""` (the item
itself) is fine.

| Operation | What it does | It fails when |
| --- | --- | --- |
| `set` | Sets a property of an object, or replaces an item of an array | The path does not exist; the index is past the end of the array |
| `delete` | Removes a property of an object | The path does not exist (arrays use `splice`) |
| `splice` | Removes `deleteCount` items at `index` and inserts `inserts` there | The path is not an array |
| `addToSet` | Appends the value to the array unless an equal one is there | The path is not an array |
| `deleteFromSet` | Removes every item equal to the value | The path is not an array |
| `expect` | Changes nothing. Checks that the value at `path` equals `value` | It does not |
| `expectMissing` | Changes nothing. Checks that the object at `path` has no property `key`, or that the array at `path` has no item with the key `key` (`{ id: "t7" }`) | The property or the item is there; `path` is not an object or an array, or a key is given for the wrong one |
| `expectPresent` | Changes nothing. Checks that the object at `path` has the property `key`, or that the array at `path` has an item with the key `key` | The property or the item is not there; `path` is not an object or an array, or a key is given for the wrong one |
| `move` | Takes the item at `from` of an array to `to`, as the item is by then | The path is not an array; the item, or the one it goes next to, is gone |
| `setIf` | Sets a property, or an item of an array, if what is there meets the condition `if`; does nothing otherwise | The path does not exist; the index is past the end of the array |
| `add` | Adds `by` to the number at `key` | What is there is not a number |
| `sort` | Sorts the array as it is by then, by the keys `by` ([Sorting a list](#sorting-a-list)) | The path is not an array; `by` is not a list of 1 to 16 keys |
| `reverse` | Reverses the array as it is by then | The path is not an array |
| `text` | Applies `edits` in order to the string at `key`, each one at a position in what the previous one left ([Editing a text](#editing-a-text)) | What is there is not a string, or not the one `guard` is the `textGuard` of; an edit goes past the end or cuts a surrogate pair |

When one operation fails, the whole transaction fails. That is what `expect` is for: an
operation whose only job is to fail, so that the rest of its transaction is not applied on a
state its author did not see ([Tying an edit to what you saw](#tying-an-edit-to-what-you-saw)).

## Choosing a shape for a collection

The first decision, before any edit: how a collection of things is stored. It decides what
happens when two users touch it at the same time.

| Shape | An edit names the item by | Good for |
| --- | --- | --- |
| An object by id: `tasks: { t7: {...} }` | Its property name | Most collections of things with an id |
| An object by id plus a list of ids, with [`orderedMap`](#an-object-by-id-with-an-order) | Its property name; its id in the order | The same, when users order them |
| A list, edited by position: `tasks[2]` | Its position when the log orders the edit | Lists only one user edits at a time, and lists of plain values |
| A list with [`keyedList`](#positions-and-keys) | Its id, wherever it is in the list | Short ordered lists where the order is the point: steps, columns |
| A list with [`setList`](#lists-as-sets) | Its value | Tags, member ids |

### An object by id

```ts
// the id of a task is its property name, so the task does not carry it
type Task = { title: string; status: "todo" | "doing" | "done" }
type Board = { tasks: Record<string, Task> }

update(() => {
  const board = draft(doc)
  board.tasks[id] = { title: "Deploy", status: "todo" } // add
  board.tasks[id].status = "doing" // edit: the path is ["tasks", id]
  delete board.tasks[id] // remove
})
```

Nothing has to be wrapped, at any depth, because a path through objects already says which
item:

| Alice and Bob at the same time | Result |
| --- | --- |
| Both add a task | Both are there |
| Alice edits a task, Bob edits another one | Both edits |
| Alice edits a task that Bob deletes | Alice's edit is rejected (`"opError"`) and undone |
| Both delete the same task | It is gone, and neither is rejected |

### An object by id, with an order

An object has no order. When the order matters, keep it next to the object, as a list of ids:

```ts
type Board = {
  tasks: Record<string, Task> // the items
  taskOrder: string[] // their order, and nothing else
}

const inOrder = (board: Board) => board.taskOrder.map((id) => board.tasks[id])
```

The id of an item is its property name in the object, and that same string is what the list
holds. The item itself does not need to carry it:

```ts
// after orderedMap(board.tasks, board.taskOrder).add("t9", { title: "Deploy" })
{
  tasks: { t9: { title: "Deploy" } },
  taskOrder: ["t9"],
}
```

Items are still edited by plain paths. What changes is that adding and removing touch two
places, and that moving has to say which id, not which position. `orderedMap` does both.

### `orderedMap(items: Record<string, T>, order: string[]): StateSyncLogOrderedMap`

Used inside a recipe, with the object and its list of ids.

```ts
import { draft, orderedMap, update } from "state-sync-log"

update(() => {
  const board = draft(doc)
  const tasks = orderedMap(board.tasks, board.taskOrder)

  tasks.add("t9", { title: "Deploy", status: "todo" }) // at the end
  tasks.add("t10", task, { after: "t3" }) // or "start", "end", { before: id }
  tasks.move("t9", { before: "t3" })
  tasks.remove("t1") // true if it was there

  tasks.get("t9") // the same draft as board.tasks.t9
  tasks.has("t9") // true
  tasks.values() // the drafts, in order

  board.tasks.t9.title = "Deploy on Friday" // editing needs no helper
})
```

| Method | Operations it records | When the log orders them |
| --- | --- | --- |
| `add(id, item, to?)` | A `set` in the object and an insertion in the list | Next to that id, wherever it is by then. Rejected if that id is gone. `to` is a `StateSyncLogListPosition`: `"start"`, `"end"`, `{ before: id }` or `{ after: id }` |
| `move(id, to)` | A removal and an insertion in the list, both by id | The item is not touched. Rejected if the item, or the id it goes next to, is gone |
| `remove(id)` | A `delete` in the object and a `deleteFromSet` in the list | Fine if somebody else removed it first |

`add` throws an `"opError"` if the id is taken; `add` and `move` throw one if the id they refer
to is not there.

| Alice and Bob at the same time | Result |
| --- | --- |
| Both add at the end | Both are there, in the order the log gave them |
| Alice moves a task, Bob moves another one | Both moves |
| Both move the same task | It ends where the later of the two said |
| Alice reorders half the list, Bob puts a task after `t3` | Bob's task is after `t3`, wherever Alice left it |
| Alice removes a task that Bob moves, or that Bob puts something next to | Bob's edit is rejected (`"opError"`) and undone |

The same holds for a client that was offline for a week: its moves say ids, so they land where
it meant, or are rejected if what they refer to no longer exists.

The object and the list must hold the same ids. Every method keeps them so within its
transaction; a rule makes it impossible for any other edit to break it:

```ts
const sameIds = (board: Board) =>
  board.taskOrder.length === Object.keys(board.tasks).length &&
  board.taskOrder.every((id) => id in board.tasks)
```

The rest of this page is about lists.

## Positions and keys

This is the decision to make when a collection is a list.

By default operations are **positional**: `board.tasks[2].title = "x"` means "set the title of
the third task". The operation is applied to whatever the list is when the log orders it. If
Bob inserted a task at the top in the meantime, Alice's edit renames another task.

For lists of objects that have an id, `keyedList` makes operations say **which item** instead of
which position.

### `keyedList(draft: T[], keyField: string): StateSyncLogKeyedList`

Used inside a recipe.

```ts
import { draft, keyedList, update } from "state-sync-log"

update(() => {
  const board = draft(doc)
  const tasks = keyedList(board.tasks, "id") // board.tasks must come from the draft

  const task = tasks.get("t7") // a draft, or undefined
  if (task) {
    task.title = "New title" // reaches t7 wherever it is by then
  }

  tasks.has("t3") // true
  tasks.remove("t3") // true if it was there
  tasks.insertAfter("t7", newTask) // or insertBefore
  tasks.push(lastTask) // or unshift, to put it first
  tasks.move("t9", { after: "t7" }) // or { before: "t7" }, "start", "end"
  tasks.expectPresent("t2") // rejected if t2 is gone by then; or expectMissing
})
```

| Method | Operation it records |
| --- | --- |
| `get(key)` | None by itself. Every edit made through the draft it returns, at any depth, names the item by its key |
| `remove(key)` | A `splice` at that item |
| `insertBefore(key, ...items)`, `insertAfter(key, ...items)` | A `splice` at, or after, that item. Throws an `"opError"` if the anchor is not in the list |
| `push(...items)`, `unshift(...items)` | A `splice` at `"end"`, or at 0, that says the key field of the items, so they can be undone by key |
| `move(key, position)` | A `move`, by key: the item goes as it is when the log orders it, with what others changed in it meanwhile. `position` is `"start"`, `"end"`, `{ before: key }` or `{ after: key }` (a `StateSyncLogListPosition`, as in `orderedMap`) |
| `expectPresent(key)`, `expectMissing(key)` | An `expectPresent` or `expectMissing`, by key: the transaction is rejected unless the item is still there, or is still not there, when the log orders it. Changes nothing. Throws an `"opError"` if that is already not so |

A keyed operation fails, and its transaction is rejected, **only if that item is gone** when the
log orders it:

```ts
// Bob deletes t1 while Alice renames it
update(() => {
  keyedList(draft(bob).tasks, "id").remove("t1")
})
const tx = update(() => {
  keyedList(draft(alice).tasks, "id").get("t1")!.title = "renamed"
})

await tx!.whenDecided() // { kind: "rejected", reason: "opError", ... }
alice.getState().tasks // []: her rename was undone
```

What is and is not keyed:

| Code inside a recipe | Operation |
| --- | --- |
| `keyedList(board.tasks, "id").get("t7").title = "x"` | By key |
| `board.tasks[2].title = "x"` | By position |
| `board.tasks.find((task) => task.id === "t7").title = "x"` | By position: `find` only locates it |
| `board.tasks.push(task)` | At the end of the list, as it is when the log orders it |
| `board.tasks.unshift(task)`, `board.tasks.splice(2, 0, task)` | By position |

Positions and keys can be mixed in the same document and in the same path. Keys are expected to
be unique in their list; with duplicates, the first match is the item.

An operation names the item by its key, and a key reaches the first item that has it. So an
item that `get` handed out is named by its key **only while it is the first one with that key
in its list**. If the recipe puts another item with its key before it (an `unshift`, a
`reverse`, a key written into another item), gives it the key of an item before it, or puts it
in the list a second time, an edit of it, or of anything in it, throws a `TypeError` instead
of reaching the other item. Nothing is changed and nothing is recorded by the edit that throws.

To move an item, use `move`, or take it out before it goes back in. To replace one, write the
new content into it, or remove it before the new one goes in. Either way, edit it while it is
the first one with its key:

```ts
import { draft, keyedList, replace, update } from "state-sync-log"

update(() => {
  const board = draft(doc)
  const tasks = keyedList(board.tasks, "id")

  const t7 = tasks.get("t7")!
  board.tasks.push(t7) // t7 is in the list twice
  // t7.title = "x" here would throw: the second t7 is not the first one with its key
  tasks.remove("t7") // the first one goes
  t7.title = "moved" // fine: it is in the list once

  // a replacement that keeps the item: it stays the first one with its key
  replace(tasks.get("t3")!, newT3)
  // or one that takes the old item out first
  tasks.remove("t4")
  tasks.insertAfter("t3", newT4)
})
```

An item is named by its key **in the list that handed it out**. If the recipe moves it to
another list and edits it there without getting it again, the edit names it by its position
in that list. Get it again from the list it is in:

```ts
import { draft, keyedList, update } from "state-sync-log"

// a board with two lists of tasks: { tasks: Task[]; archived: Task[] }
update(() => {
  const board = draft(doc)
  const task = keyedList(board.tasks, "id").get("t7")!
  keyedList(board.tasks, "id").remove("t7")
  board.archived.push(task)
  // task.title = "x" here would name it by its position in archived
  keyedList(board.archived, "id").get("t7")!.title = "x" // "the item t7 of archived"
})
```

A draft cannot be put inside itself, nor inside something it holds (`task.subtasks.push(task)`):
the state is a tree. That throws a `TypeError`, and nothing is changed or recorded. To put a
copy of it, give its value: `task.subtasks.push(current(task))`.

### Item keys in raw operations

An item key is an object with one property, anywhere a position can go:

```ts
doc.emit([
  { kind: "set", path: ["tasks", { id: "t7" }], key: "title", value: "New title" },
  { kind: "splice", path: ["tasks"], index: { id: "t3" }, deleteCount: 1, inserts: [] },
  {
    kind: "splice",
    path: ["tasks"],
    index: { after: { id: "t7" } },
    deleteCount: 0,
    inserts: [newTask],
  },
])
```

```ts
type StateSyncLogItemKey = Readonly<Record<string, string | number>> // exactly one property
type StateSyncLogOpPath = readonly (string | number | StateSyncLogItemKey)[]
type StateSyncLogSpliceIndex = number | "end" | StateSyncLogItemKey | { after: StateSyncLogItemKey } // "end": what push records
```

In a list of strings or numbers, the empty property name gives the item that **is** that value.
It is what `orderedMap` records for its list of ids:

```ts
doc.emit([
  // add("t9", item, { after: "t7" })
  {
    kind: "splice",
    path: ["taskOrder"],
    index: { after: { "": "t7" } },
    deleteCount: 0,
    inserts: ["t9"],
  },
  // move("t3", { before: "t7" })
  { kind: "move", path: ["taskOrder"], from: { "": "t3" }, to: { "": "t7" } },
])
```

What listeners get from `getAppliedOps()` is always positional, so nothing downstream needs to
know about keys.

## Lists as sets

### `setList(draft: T[]): StateSyncLogSetList`

Used inside a recipe, like `keyedList`. For lists where a value is either in or out, and order
and duplicates do not matter: tags, member ids, favourites.

```ts
import { draft, setList, update } from "state-sync-log"

update(() => {
  const tags = setList(draft(doc).tags)

  tags.add("urgent") // true if it was added
  tags.remove("old") // true if it was there
  tags.has("urgent") // true

  tags.add(...selected) // several at once: a union
  tags.remove(...unselected) // a difference
})
```

| Method | Operation it records | When the log orders it |
| --- | --- | --- |
| `add(...values)` | An `addToSet` per value that is not already in this client's list | Adds the value unless an equal one is there |
| `remove(...values)` | A `deleteFromSet` per value that is in this client's list | Removes every item equal to the value; none is fine |
| `has(value)` | None | |

Neither operation can fail because of what others did, and values are compared by content.

`setList` and `keyedList` wrap a list **of the draft**. A list the recipe creates is one too
once it is assigned and read back:

```ts
update(() => {
  const board = draft(doc)
  board.tags = [] // or: board.tags ??= []
  setList(board.tags).add("urgent") // board.tags, not the [] above
})
```

There is no `clear`, `intersection` or "keep only these": they cannot be said as "this value is
in" or "this value is out", so what they do to values that others add at the same time would
depend on what this client happened to see. To read the set (size, iteration), use the array.

The difference with the array methods shows when two users do the same thing at once:

| Alice and Bob add "urgent" at the same time | Result |
| --- | --- |
| Both with `board.tags.push("urgent")` | `["urgent", "urgent"]` |
| Both with `setList(board.tags).add("urgent")` | `["urgent"]` |

## Sorting a list

### `sortList(draft: T[], ...keys: StateSyncLogSortListKey<T>[]): void`

Used inside a recipe, like `keyedList`. It sorts by the first key, the items that tie by the
next one, and so on; the items that tie on every key keep their order.

```ts
import { draft, sortList, update } from "state-sync-log"

update(() => {
  const board = draft(doc)
  // by status, and those with the same status by title, Z to A, with "a" and "A" the same letter
  sortList(
    board.tasks,
    { by: (task) => task.status },
    { by: (task) => task.title, order: "desc", caseInsensitive: true }
  )

  sortList(board.tags) // a list of strings or numbers: by the item itself, A to Z
  sortList(board.tags, { order: "desc" }) // Z to A
})
```

| Key | What it is |
| --- | --- |
| `by` | A function that reads what to compare from an item: `(task) => task.status`, `(task) => task.meta?.due`, `(row) => row.dates[0]`. Left out, the item itself, which only a list of strings, numbers, booleans or `null` may do |
| `order` | `"asc"` (when left out) or `"desc"` |
| `caseInsensitive` | Strings compare with `A` to `Z` taken as `a` to `z`. Only those letters: the case of the others depends on the version of Unicode of each JavaScript engine, and two clients would sort differently |

`by` is not called on the items. It is called once on a stand-in that writes down the path it
reads (`["meta", "due"]`), and that path is what the op has: every client reads it from the items
it has when the log orders the sort, which are not the ones here. So `by` may only read a path,
and anything else throws, also on an empty list:

| `by` | |
| --- | --- |
| `(task) => task.meta?.due` | Reads `meta`, and `due` in it |
| `(task) => task.meta.due` | Does not type, when `meta` may be missing: an item without one is not an error, it goes last |
| `(task) => task.due ?? 0` | Does not type, and throws: what is missing cannot be read as `0` |
| `(task) => task.title.toLowerCase()` | Does not type, and throws: use `caseInsensitive` |
| `(row) => row.dates.length` | Does not type. Of a list, only a position is read: `length` leads nowhere |
| `(task) => task.a \|\| task.b` | Throws |

What compares below what: `null`, `false`, `true`, numbers, strings (by UTF-16 code unit, so
`"Z"` before `"a"`), lists and objects. Lists tie with lists, and objects with objects. An item
that has nothing at `by` goes last, in either order.

What is recorded is the sort, not the order it gave here: it sorts the list it finds when the
log orders it. It is recorded also when the list was in order already, since what others do to
it meanwhile may have put it out of order.

| Alice sorts the tasks by title, and the log orders a rename by Bob first | Result |
| --- | --- |
| Alice with `board.tasks.sort((a, b) => ...)` | Alice's copies of the tasks write over the rename |
| Alice with `sortList(board.tasks, { by: (task) => task.title })` | The rename is kept, and the task sorted by its new title |

A list is sorted once: what is inserted after the sort, by Alice or by others, goes where it is
inserted. A list that must always be sorted is better sorted where it is read.

`board.tasks.reverse()` is recorded as a `reverse`, which reverses the list it finds. Two that
are made at the same time cancel each other.

After a sort in a recipe, an item reached by position is the one at that position here, which
on a list others changed may be another one. To edit an item after sorting, reach it by key with
[`keyedList`](#positions-and-keys).

## Tying an edit to what you saw

An edit is decided on what its author **saw**, and applied to what the document **is** when the
log orders it. Usually the difference does not matter: if Alice and Bob both rename a task, the
last one wins and that is fine. Sometimes it does matter, because the new value was computed
from the old one, or the edit only made sense for the value that was there:

Suppose a task also had `votes: number` and `assignee: string | null`:

| Alice and Bob at the same time | Without `expect` | What is wanted |
| --- | --- | --- |
| Both read `votes: 5` and write `6` | `6`: one vote is lost | The second is rejected, and retries with `7` |
| Both take the unassigned task (`assignee = "alice"`, `= "bob"`) | Both see "it is mine" for a moment; the last one silently wins | The second is rejected and told so |
| Alice deletes `tasks[2]` while Bob inserts a task at the top | Alice deletes another task | Alice's delete is rejected |

The rules cannot catch these: every one of those final states is valid. What is wrong is the
step, not the result. An `expect` operation says "this edit is only good if this value is still
what I saw".

### `expectUnchanged(property: () => unknown): void`

Used inside a recipe. Records an `expect` with the value the property has now, given as a
function that returns it ([Naming the property](#naming-the-property)): a
value, or a whole object or list. If the value is another one when the log orders
the transaction, the transaction is rejected with `"opError"`, for everybody, and its author
finds out through `subscribeTxRejected` and `tx.whenDecided()`
([The life of an edit](./05-life-of-an-edit.md)).

```ts
import { draft, expectUnchanged, update } from "state-sync-log"

// a vote that is never lost
function vote(taskIndex: number) {
  return update(() => {
    const task = draft(doc).tasks[taskIndex]
    expectUnchanged(() => task.votes) // rejected if somebody voted meanwhile
    task.votes += 1
  })
}

const decision = await vote(0)!.whenDecided()
if (decision.kind === "rejected") {
  vote(0) // again, on the new count
}

// taking a task only if nobody has it
update(() => {
  const task = draft(doc).tasks[0]
  expectUnchanged(() => task.assignee) // still null when the log orders this?
  task.assignee = me
})

// deleting by position the task I am looking at
update(() => {
  const board = draft(doc)
  expectUnchanged(() => board.tasks[2].id)
  board.tasks.splice(2, 1)
})
```

It costs the size of the value in the transaction, so expect a property, not a big object. For
"the item I mean, wherever it is", `keyedList` is the better tool: it finds the item instead of
rejecting the edit. `expectUnchanged` is for "only if nothing changed here".

### `expectMissing(property: () => unknown): void` and `expectPresent(property: () => unknown): void`

Used inside a recipe, as `expectUnchanged`, for whether a property is there rather than what it
holds. `expectMissing` records an `expectMissing`: the transaction is rejected with `"opError"`
if, when the log orders it, the object has the property. `expectPresent` records an
`expectPresent`: it is rejected unless the object still has the property, whatever it holds by
then. Neither changes anything, and both cost only the key.

```ts
import { draft, expectMissing, expectPresent, keyedList, update } from "state-sync-log"

// a name that two users cannot both take
update(() => {
  const root = draft(doc)
  expectMissing(() => root.userByName[name])
  root.userByName[name] = userId
})

// a task for a project that nobody deleted meanwhile
update(() => {
  const root = draft(doc)
  expectPresent(() => root.projects[projectId])
  root.tasks[taskId] = { projectId, title }
})

// the same, for an item of a list by its key
update(() => {
  const board = draft(doc)
  keyedList(board.columns, "id").expectPresent(columnId)
  keyedList(board.tasks, "id").push({ id: taskId, columnId, title })
})
```

The property has to be one of an object: an item of a list is named by its key, with
[`keyedList`](#positions-and-keys)'s `expectMissing(key)` and `expectPresent(key)`. If what is
expected is already not so in the recipe (the property is there for `expectMissing`, or is not
for `expectPresent`), the edit could not be accepted: the helper throws a `StateSyncLogError`
with the code `"opError"`, which `update` throws and `check` gives as its answer.

## Counting, and setting on a condition

Some edits are decided on a value the author saw, and can be said so that nothing is lost
and nobody is rejected:

| Alice and Bob at the same time | With an assignment | With the helper |
| --- | --- | --- |
| Both vote: `task.votes += 1` on `5` | `6`: one vote is lost | `increment(() => task.votes)`: `7` |
| Both write the first comment of a post: `comments[postId] = [comment]` | Only the second comment is left | `setIfMissing(() => comments[postId], []).push(comment)`: both |
| Both mark a chat as read: `readUpTo = time` | It goes back if the earlier one is ordered last | `setIf(() => chat.readUpTo, { "<": time }, time)`: the later one |

### Naming the property

These helpers, and `expectUnchanged`, take the property as a function that returns it, so
that it is written as anywhere else, with its types and its autocompletion. The property is the
last one the function reads from the draft, and it has to be the very thing it returns:

```ts
increment(() => board.tasks[0].votes) // the property "votes" of board.tasks[0]
increment(() => board.stock[itemId], -2) // a key that is only known when it runs
increment(() => board.tasks[0].votes + 1) // throws: that is not a property
```

The function only names the property: what it reads on the way has to be there. If something
on the way is missing it throws, with or without `?.`: `() => board.byPost?.[postId]` with no
`byPost` does not end at `byPost` in silence. When a step of the way may be missing, make it
first:

```ts
update(() => {
  const byPost = setIfMissing(() => draft(doc).commentsByUser[userId], {})
  setIfMissing(() => byPost[postId], []).push(comment)
})
```

Work out anything else before the function, not in it: `() => board.list[board.cursor ?? 0]`
throws if there is no `cursor`.

### `increment(property: () => number, by = 1): number`

Used inside a recipe. Records an `add`, which adds to the number that is there when the log
orders it, whatever it is by then. Returns the number as the recipe sees it. A negative `by`
takes away. It throws if the property is not a number.

```ts
import { draft, increment, update } from "state-sync-log"

update(() => {
  const board = draft(doc)
  increment(() => board.tasks[0].votes)
  increment(() => board.stock[itemId], -2)
})
```

Use `expectUnchanged` instead when the edit must be rejected if the number changed (the last
unit in stock, a balance that cannot go below zero: the rules decide that on the result).

### `setIfMissing(property: () => T, value: T): T`

Used inside a recipe. Returns the property, made with `value` if the object does not have it.
Records a `setIf` whose condition is `"missing"`, which sets the property only if it is missing
when the log orders it: of two clients that make it at once, the first one makes it and the
second one finds it made.

```ts
import { draft, setIfMissing, update } from "state-sync-log"

update(() => {
  setIfMissing(() => draft(doc).commentsByTask[taskId], []).push(comment)
})
```

It is recorded even when the property is there already: if somebody deleted it meanwhile, it
is made again instead of rejecting the edit.

### `setIf(property: () => T, condition, value: T): T`

Used inside a recipe. Sets the property to `value` if what it holds meets the condition, and
returns what it holds afterwards. Records a `setIf`, which is decided again when the log orders
it, on what the property holds by then. One whose condition is not met is skipped: the rest of
the transaction is applied, where `expectUnchanged` would reject all of it.

```ts
import { draft, setIf, update } from "state-sync-log"

update(() => {
  // "read up to" never goes back, whichever device is ordered last
  setIf(() => draft(doc).readUpTo[userId], { "<": messageTime }, messageTime)
})

update(() => {
  // the first one to take the task has it; the others change nothing
  setIf(() => draft(doc).tasks[0].assignee, { "==": null }, me)
})
```

| Condition | Met when |
| --- | --- |
| `"missing"` | The object does not have the property |
| `"present"` | The object has the property, whatever it holds: an edit that must not bring back what somebody deleted |
| `{ "==": value }`, `{ "!=": value }` | What is there is, or is not, equal to `value` by content |
| `{ "<": value }`, `{ "<=": value }`, `{ ">": value }`, `{ ">=": value }` | Both are numbers, or both are strings, and they compare so |

A comparison is never met by a property that is missing: a `"readUpTo"` that may not be there
is made first with `setIfMissing`. The property can be an item of a list, by its position.
The value cannot be `undefined` (in `setIf` or `setIfMissing`): there is no operation that
deletes on a condition, so it throws instead.

## Editing a text

Assigning a property sends its whole new value, and the last write wins. For a long text that
someone edits in a field (a description, a note), that is two problems: every keystroke sends
the whole text, and if somebody else changed it meanwhile, their change is lost without a
word. `editText` sends only what changed, and only to the text it was made on.

### `editText(property: () => string): StateSyncLogEditText`

Used inside a recipe. The property is given as a function that returns it, as in
[the other helpers](#naming-the-property): a property of a draft object, or an item of a list of
strings by its position, that holds a string.

```ts
import { draft, editText, keyedList, update } from "state-sync-log"

// from a text field: only what changed is sent
update(() => {
  const task = keyedList(draft(doc).tasks, "id").get(taskId)!
  editText(() => task.title).set(input.value)
})

update(() => {
  const title = editText(() => draft(doc).tasks[0].title)
  title.splice(0, 0, "[urgent] ")
  title.splice(title.get().length, 0, "!") // one operation with the one above
})
```

| Method | Records |
| --- | --- |
| `get()` | Nothing. The text as the recipe has it now |
| `set(value)` | A `text` operation that turns the text into `value`: one edit, from the first character that differs to the last. None if it is the same text |
| `splice(at, del, insert = "")` | A `text` operation that removes `del` characters at `at` and inserts `insert` there |

- **It applies only to the text it was made on.** The operation carries the hash of the whole
  text it was made on: the one this client shows, its own edits still pending included. When
  the log orders it, it applies if the text is still that one. If not, the transaction is
  rejected with `"opError"` for everybody, as with
  [`expectUnchanged`](#expectunchangedproperty---unknown-void), and its author finds out
  through `subscribeTxRejected` and `tx.whenDecided()`. The edits one client makes one after
  another, offline too, are each made on the text the one before left, so they all apply.
- **Two people typing in one field reject each other.** The edit the log orders second is
  rejected, and its author sees the other's text. It is for a text one person edits at a time,
  however long. For live editing of one text by several people, keep that text in a text CRDT
  (Yjs, Automerge) beside the document.
- **It guards the text, not the item.** `editText(() => draft(doc).tasks[2].title)` applies to
  whatever task is at position 2 when the log orders it, if its title is the same text. Reach
  the item by key, with [`keyedList`](#positions-and-keys).
- The guard is a 128-bit non-cryptographic hash: it detects a text that changed, not one made
  on purpose to have the same hash. Such a collision would apply the edit to a different text,
  the same way on every client, so they never disagree.
- Positions and lengths count UTF-16 code units, as `length` and `slice` do. An edit past the
  end, or one that cuts an emoji (a surrogate pair) in two, throws a `TypeError`, as does a
  property that holds something that is not a string: the positions come from the text the
  recipe has, so that is a bug. A `text` operation given to `emit` that does so is an
  `"opError"`.
- A property that is not there or is `null` (somebody deleted it, or the list is shorter by
  now) depends on
  what others did, not on the recipe: `get`, `set` and `splice` throw a `StateSyncLogError`
  with the code `"opError"`, as [`keyedList`](#positions-and-keys) does for an item that is
  gone. `update` throws it, and `check` gives it.
- What `editText` returns is for the recipe it was made in: used after it, it throws a
  `TypeError`, as a draft does.
- The edits of one property made one right after another in a recipe make one operation,
  applied in order: each position is in the text the edits before it left. Any other change
  recorded in between starts another one, made on the text as it is by then.
- Listeners and [bindings](./14-mobx.md) see a `set` of the new text, as for an assignment.
- The text is hashed when the edit is made, and once more by every client that applies it:
  about 0.1 ms for 100 KB, 1 ms for 1 MB. A long text is stored in pieces of about 4 KB, so the
  commit after an edit uploads a piece or two of it, not the whole text.

## What a recipe can and cannot write

The details of [`update`](#updaterecipe---void-statesynclogtx--null) that matter now and then.

### `undefined`, holes and keys

JSON has no `undefined`, so in a recipe it means "not there", as it does in `JSON.stringify`:

```ts
// with settings: { theme?: string } and tasks that may have an assignee
update(() => {
  const board = draft(doc)
  board.settings.theme = undefined // the same as: delete board.settings.theme
  board.tasks[0] = { id: "t1", title: "Deploy", status: "todo", assignee: undefined } // stored without assignee
  board.tags[0] = undefined // throws "invalidValue": a list has no "not there". Use null, or splice
})
```

A list has no holes either, so its `length` can be assigned only to make it shorter, and an
item is removed with `splice`, not `delete`:

```ts
update(() => {
  const board = draft(doc)
  board.tags.length = 0 // empties the list: a splice that removes every item
  board.tags.length = 5 // throws when the list has fewer than 5 items: it would leave holes
  delete board.tags[0] // throws: it would leave a hole. board.tags.splice(0, 1) removes it
})
```

Every string is a valid key of an object but one: `__proto__`. JavaScript takes that name for
the prototype of the object and not for a property, so the library refuses it. A value that has
the key, or an edit that writes, deletes or goes through it, throws `"invalidValue"`. A map
keyed by text that people type (`board.byName[name]`) has to refuse or escape that one name.

A key is 4096 characters long at most, and a longer one throws `"invalidValue"` in the same
way. Values have no such limit: a long text is a value, not a key.

### Array methods and `sort`

`sort(compare)` sends the whole list: the transaction replaces every item, so it is as large as
the list, and it writes over what others changed in it meanwhile. `sortList` and `reverse` do
not: they are sent as a `sort` and a `reverse`, which sort and reverse the list as it is when
they are applied ([Sorting a list](#sorting-a-list)). To change the order of a few items, move
them: `keyedList.move` or `orderedMap.move`
([Choosing a shape for a collection](#choosing-a-shape-for-a-collection)), or a `move`
operation.

The callbacks of array methods get the items as drafts, the comparator of `sort` included: what
a comparator writes to an item is an ordinary edit, recorded before the sort, and the order is
the one its answers give. Adding, removing or replacing items of the list while it is sorted
throws a `TypeError`.

## When an edit throws

`update` and `emit` throw a `StateSyncLogError`, and then nothing changed and
nothing was sent:

```ts
try {
  update(() => {
    draft(doc).tasks[0].title = "  "
  })
} catch (error) {
  if (isStateSyncLogError(error, "validation")) {
    error.message // the reason, if the rules give one (see Validation)
  } else {
    throw error
  }
}
```

| `code` | Meaning |
| --- | --- |
| `"validation"` | The rules reject the resulting state |
| `"opError"` | An operation cannot be applied: a path that does not exist, an `expect` that does not hold, an item key that is not there, a `text` operation made on another text |
| `"invalidValue"` | A value is not valid JSON: `NaN`, a `Date`, `undefined` as an item of a list, a hole in an array. Or it would nest the document more than 1024 levels deep. Or an object has a key named `__proto__` or longer than 4096 characters, or an edit writes, deletes or goes through such a key |
| `"readOnly"` | This client may not write |
| `"stopped"` | The document is stopped or disposed |
| `"tooLarge"` | The transaction is bigger than the server accepts (1 MB by default) |
| `"outboxFull"` | Too much is waiting to be sent (`maxOutboxBytes`) |

To know beforehand, without a `try`, there is [`check`](#checkrecipe---void-statesynclogerror--null).

A transaction is all or nothing here too: if the second operation breaks a rule, the first one
is not applied either.

A local edit can be refused although the server would have accepted it, because the local view
is a little behind. Example: the limit is 3 in "doing", Alice sees 3, and Bob just moved one out
but it has not reached her yet. She retries a moment later.

## Operations without a document

### `createOps(state, recipe): { nextState, ops }` and `applyOps(state, ops): State`

Pure functions over immutable states. They are what `update` and the replay use inside.

```ts
import { applyOps, createOps, keyedList } from "state-sync-log"

const { nextState, ops } = createOps(board, (draft) => {
  keyedList(draft.tasks, "id").get("t1")!.status = "done"
})
// ops: [{ kind: "set", path: ["tasks", { id: "t1" }], key: "status", value: "done" }]

applyOps(board, ops) // equal to nextState; board is not modified
```

Inside a recipe, `current(draft)` gives the plain value a draft has now, `original(draft)` the
one it had before the recipe, and `isDraft(value)` tells drafts apart.
