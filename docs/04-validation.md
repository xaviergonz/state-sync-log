# 4. Validation

[Index](./README.md) · Previous: [Editing](./03-editing.md) · Next: [The life of an edit](./05-life-of-an-edit.md)

## Overview

The rules are one function that checks a state, and throws if it is not valid. Every client runs it for every
transaction: for its own edits when they are made, and for everybody's when the log orders them.
A transaction that leaves the state invalid never happened, for anybody.

Where the rules run, and where they do not:

| | Runs your rules |
| --- | :---: |
| The client that makes the edit, inside `update` / `emit` | Yes: against what that client sees |
| Every client, when the transaction arrives in the log | Yes: against the state the log gives |
| The server | **Never** |

So the rules are client code. All clients of a document must run the same ones, including
read-only clients and clients with no UI (a bot, an exporter that loads the document).

## Writing the rules

### `validate: (candidate, context) => void | undefined`

The rules are an option of the document, next to `version`, which is `1` until a release
changes them ([Versions and migrations](./09-versions.md)).

```ts
// `void | undefined` and not plain `void`: a function that answers true or false does not compile
type StateSyncLogValidate<State> = (
  candidate: State,
  context: { previous: State }
) => void | undefined
```

```ts
import { failValidation, StateSyncLogDoc } from "state-sync-log"

const doc = await StateSyncLogDoc.load<Board>({
  connection,
  validate: (board) => {
    if (board.tasks.filter((task) => task.status === "doing").length > 3) {
      failValidation("at most 3 tasks in doing")
    }
  },
})
```

- It returns nothing. If it returns, the transaction is valid.
- To reject the transaction, throw a `StateSyncLogError` with the code `"validation"`.
  `failValidation` (below) does it.
- `candidate` is the state after the transaction, `previous` the one before.
- Without `validate` (or `applyTx`, below), every transaction that can be applied is valid.

### `failValidation(message?: string): never`

Rejects the transaction that is being validated. It is one line, and using it or writing the
`throw` by hand is the same:

```ts
function failValidation(message?: string): never {
  throw new StateSyncLogError("validation", message)
}
```

The message reaches whoever made the edit:

```ts
import {
  draft,
  failValidation,
  isStateSyncLogError,
  type StateSyncLogValidate,
  update,
} from "state-sync-log"

const validate: StateSyncLogValidate<Board> = (board) => {
  if (board.tags.length > 2) {
    failValidation("at most 2 tags")
  }
}

try {
  update(() => {
    draft(doc).tags.push("a", "b", "c")
  })
} catch (error) {
  if (isStateSyncLogError(error, "validation")) {
    error.code // "validation"
    error.message // "at most 2 tags"
  }
}
```

The same convention holds wherever rules are written: in `validate`, inside `memoValidation`,
and in the rules of a [binding](./14-mobx.md).

A validator written to answer `true` or `false` does not compile, and if it gets past the
compiler it is reported as a bug of the rules (see
[When the validator throws something else](#when-the-validator-throws-something-else)): a
`false` that nobody reads would otherwise accept everything.

### The rules must be deterministic

What it decides may depend only on `candidate` and `previous`. Every client has the same two
for every entry of the log, so every client reaches the same answer.

```ts
// WRONG: two clients replaying the same entry at different times disagree
validate: (board) => {
  if (board.tasks.some((task) => task.dueDate <= Date.now())) {
    failValidation("due in the past")
  }
}

// RIGHT: the time is part of the data the author wrote
validate: (board) => {
  if (board.tasks.some((task) => task.dueDate <= task.createdAt)) {
    failValidation("due in the past")
  }
}
```

No `Date.now()`, no `Math.random()`, no network, no reading anything that is not in the state. A
client that validates differently accepts transactions the others reject, and stops seeing what
they see.

**The order of the keys of an object is not part of the state.** The client that made an edit
sees the keys in the order it wrote them; one that loaded the document sees them sorted. A rule
that depends on that order (`Object.keys(board.columns)[0]`, the first one a `for...in` meets)
decides differently in each. Sort the keys, or keep the order in a list.

### Rules about the change

With `previous`, a rule can be about the transition and not only about the result:

```ts
const validate: StateSyncLogValidate<Board> = (board, { previous }) => {
  for (const before of previous.tasks) {
    if (before.status !== "done") {
      continue
    }
    const after = board.tasks.find((task) => task.id === before.id)
    if (after && after.status !== "done") {
      failValidation("a task that is done cannot go back")
    }
  }
}
```

## Validating only what changed

### The validator is tracked

A document notes what the validator reads of the state, and runs it again only for a
transaction that touches something it read, as a computed value does.

```ts
const validate = (board: Board) => {
  // reads the status of every task, and nothing else
  if (board.tasks.filter((task) => task.status === "doing").length > 3) {
    failValidation()
  }
}

update(() => {
  draft(doc).tasks[0].title = "renamed" // no status changed: `validate` does not run
})
update(() => {
  draft(doc).tasks[0].status = "doing" // it runs
})
```

There is nothing to turn on, and the decisions are the ones that running it every time would
give. What changes is how often it runs:

- The state it gets is a read-only view of the real one, with the same values. `===` between
  two things taken from it says what it would say between the real objects.
- A validator that asks for `previous` decides about the change, so it runs for every
  transaction. What a transaction did not touch keeps its identity
  (`board.tasks[3] === previous.tasks[3]`), which is how such a rule finds what changed.

One function is one unit: the validator above stops being skipped the day it also checks
titles, because then most transactions touch something it reads. `memoValidation` makes the units smaller.

### `memoValidation(fn: (value, ...rest) => void): (value, ...rest) => void`

A unit per object. `fn` runs for an object only if what it read of that object changed since
the last time; otherwise the outcome is the one it had: nothing if it was valid, the same
error thrown again if it was rejected.

```ts
import { failValidation, memoValidation } from "state-sync-log"

const validTask = memoValidation((task: Task) => {
  if (task.title.trim() === "") {
    failValidation(`task ${task.id} needs a title`)
  }
})

const validate = (board: Board) => {
  board.tasks.forEach(validTask)
}
```

| Edit | `validate` | `validTask` |
| --- | --- | --- |
| A status changes | Does not run: nothing read a status | Does not run |
| A title changes | Does not run: it read no title itself | Runs for that task only |
| A task is added | Runs: it read the list | Runs for the new task only |

A transaction runs the function that read what it changed, and nothing above it. The caller
runs only if that changes the outcome (a task that was valid is not any more, or the message
is another one), or if something the caller read itself changed.

Memoized functions can call other memoized functions, and each level is its own unit:

```ts
const validElement = memoValidation((element: Element) => {
  if (element.x < 0) {
    failValidation()
  }
})
const validSlide = memoValidation((slide: Slide) => {
  slide.elements.forEach(validElement)
  if (slide.width <= 0) {
    failValidation()
  }
})
// one element moves: `validElement` runs for that element, and nothing else
```

What `fn` needs besides the object (the settings, the parent) goes in more arguments. They
are tracked the same way, so `fn` runs again for an object when what it read of any of them
changed:

```ts
const validElement = memoValidation((element: Element, slide: Slide) => {
  if (element.x > slide.width) {
    failValidation(`element ${element.id} is outside`)
  }
})

const validSlide = memoValidation((slide: Slide, settings: Settings) => {
  if (slide.title.length > settings.maxTitle) {
    failValidation("title too long")
  }
  for (const element of slide.elements) validElement(element, slide)
})

const validate = (deck: Deck) => {
  for (const slide of deck.slides) validSlide(slide, deck.settings)
}
```

| Edit | `validSlide` | `validElement` |
| --- | --- | --- |
| `settings.theme` changes | Does not run: nobody read it | Does not run |
| `settings.maxTitle` changes | Runs for every slide | Does not run: no element read it |
| The width of a slide changes | Does not run: it did not read it | Runs for the elements of that slide |
| The title of a slide changes | Runs for that slide | Does not run: the outcomes are the ones of the run before |
| An element is added to a slide | Runs for that slide | Runs for the new element only |

- An outcome is of the arguments as a whole, as in any memoized function:
  `validElement(element, slideA)` and `validElement(element, slideB)` keep one each.
- The first argument can be a primitive too (`validById(id, board.byId)`). Primitives are
  compared by value.
- Pass objects of the state. Something built on the spot (`slide.elements.filter(isSelected)`)
  is another object every time, so the function runs whenever its caller does.
- Only the arguments `fn` declares count: `list.forEach(memoized)` also passes the index and
  the list, and they are ignored.
- Calls can be conditional, and added, removed or made in another order from one
  transaction to the next.
- There is no cache to clear: the outcomes of what is no longer called are forgotten.
- Outside a document (a test that calls `validate` by hand) nothing is remembered, and the
  function just runs.

### `plainStateOf(value)`

What a validator reads is a view of the state that notes what is read, not the state itself.
It reads exactly as the state does, and two reads of the same place give the same view, so
rules rarely notice. They do when they need the object itself: to keep it after the rule
returned, to use it as the key of a `Map` of their own, or to hand it to code that is slow
through a proxy (a schema library that walks all of it).

`plainStateOf` gives the plain, frozen JSON behind a view: the same object each time for the
same data, and the one `getState()` holds once the transaction is in.

```ts
import { failValidation, memoValidation, plainStateOf } from "state-sync-log"

const validSettings = memoValidation((settings: Settings) => {
  const result = settingsSchema.safeParse(plainStateOf(settings))
  if (!result.success) {
    failValidation("bad settings")
  }
})
```

What is read from the result is not followed, so all of it counts as read: the rule above
runs again whenever anything in `settings` changes. Take it of the smallest part that is
needed, not of the whole state.

The states `applyTx` gets can hold views too: see
[MobX and mobx-keystone](./14-mobx.md#applytx-validating-with-your-own-state-engine).

### Rules over the whole state

A rule that looks at the whole state is a memoized function of the state. Each one is a unit
of its own, so a rule that is not cheap does not run because another one has to.

This is `board.ts` from [Getting started](./01-getting-started.md) rewritten that way, and the
`validate` that the rest of the tutorial uses:

```ts
// board.ts
import { failValidation, memoValidation } from "state-sync-log"

// does not run when a title changes: it never read one
const wipLimit = memoValidation((board: Board) => {
  if (board.tasks.filter((task) => task.status === "doing").length > 3) {
    failValidation("at most 3 tasks in doing")
  }
})

// runs for the task whose title changed
const validTask = memoValidation((task: Task) => {
  if (task.title.trim() === "") {
    failValidation("a task needs a title")
  }
})

// does not run when tasks change
const validTheme = memoValidation((settings: Board["settings"]) => {
  if (!["light", "dark"].includes(settings.theme)) {
    failValidation("unknown theme")
  }
})

export const validate = (board: Board) => {
  wipLimit(board)
  board.tasks.forEach(validTask)
  validTheme(board.settings)
}
```

The message given to `failValidation` is what names the rule that rejected:

```ts
try {
  update(() => {
    draft(doc).tasks[0].title = "  "
  })
} catch (error) {
  if (isStateSyncLogError(error, "validation")) {
    error.message // "a task needs a title"
  } else {
    throw error
  }
}
```

- The first rule that rejects decides, as in any function.
- On a board of 3000 tasks with three rules written this way (the limit, the titles, and
  no cycles in what each task waits for), renaming a task costs about 5 µs to validate, against 300 µs as one plain function.
  Adding a task touches every rule, so there nothing is saved.
- Memoizing per item pays when items are edited more often than the list changes: when the
  function that goes through the list has to run, a call that only finds its outcome costs
  more than a cheap check does.

## When the validator throws something else

A `StateSyncLogError` with the code `"validation"` is a decision. Anything else a validator
throws (a `TypeError`, an error of another library, a `StateSyncLogError` with another code) is
a bug in the rules, and so is a validator that returns a value. It is handled differently on
each side of the boundary:

| Where | What happens |
| --- | --- |
| In an edit of this client (`update`, `emit`, `check`) | The error is thrown to the caller as it is. Nothing changed, the document goes on |
| While replaying the log | This client cannot decide that entry, and guessing would make it diverge. The document **stops**: `getStatus().stopped` is `{ reason: "validatorFault", error }` |

```ts
const loader = StateSyncLogDoc.loader<Board>({
  connection,
  validate,
})
// here, and not after the load: the log is replayed while the document loads
loader.subscribeStatus(({ stopped }) => {
  if (stopped?.reason === "validatorFault") {
    reportBug(stopped.error)
  }
})
const doc = await loader.load()
```

A migration that throws stops the document in the same way.

A stopped document still answers `getState()`; `emit` throws `"stopped"`. It is never counted as
a rejection: the other clients, whose rules did not throw, go on.

## Skipping what was not touched assumes the previous state was valid

A validator that is not run for a transaction, and a memoized function that is not run for an
object, take the last outcome. After
releasing stricter rules ([Versions and migrations](./09-versions.md)), data that already broke them
is not noticed until somebody edits it.

## Rules that live in another state engine

If the rules are written against something that is not the JSON (a tree of mobx-keystone
models), `applyTx` replaces `validate`: [MobX and mobx-keystone](./14-mobx.md#applytx-validating-with-your-own-state-engine).
