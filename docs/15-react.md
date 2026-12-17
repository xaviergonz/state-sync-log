# 15. React and Vite

[Index](./README.md) · Previous: [MobX and mobx-keystone](./14-mobx.md)

## Overview

A `StateSyncLogDoc` is an immutable store: `getState` and `subscribe` are what
`useSyncExternalStore` asks for, and every method of a document can be passed as it is
(`doc.subscribe`, with nothing to bind). The
[`react-state-sync-log`](../packages/react-state-sync-log) package has three hooks over that,
for React 18 and 19:

| Hook | What it gives |
| --- | --- |
| `useStateSyncLogDoc(options, deps)` | A document loaded for as long as the component is mounted |
| `useStateSyncLogState(doc, select?, deps?)` | The state, or a value taken from it. Renders again only when something `select` read is different |
| `useStateSyncLogState([docA, docB], select, deps?)` | The same over several documents: `select` gets one state each |
| `useStateSyncLogStatus(doc)` | The status: connection, pending edits, why it stopped |

```tsx
import { useStateSyncLogDoc, useStateSyncLogState, useStateSyncLogStatus } from "react-state-sync-log"
import { type Board, validate } from "./board"

function BoardPage({ docId }: { docId: string }) {
  const { doc, error } = useStateSyncLogDoc<Board>(
    () => ({ connection: socket.createConnection(docId), validate }),
    [docId]
  )
  if (error) {
    return <p>Could not open the board</p>
  }
  if (!doc) {
    return <p>Loading…</p>
  }
  return <Tasks doc={doc} />
}

function Tasks({ doc }: { doc: StateSyncLogDoc<Board> }) {
  const tasks = useStateSyncLogState(doc, (board) => board.tasks)
  return (
    <ul>
      {tasks.map((task) => (
        <TaskRow key={task.id} task={task} doc={doc} />
      ))}
    </ul>
  )
}
```

## Loading

### `useStateSyncLogDoc<State>(options, deps): { doc, error, loader }`

Loads a document when the component mounts and disposes of it when it unmounts. When `deps`
change it disposes of that one and loads another.

- **`options` is a function**, called once per load: the connection it makes is made once, not
  in every render.
- **`doc`** is `null` until the document has a state to show. With
  [local persistence](./06-offline-and-commits.md) that is before the server answers.
- **`error`** is what the load rejected with: a `StateSyncLogError`
  ([Errors](./10-errors.md)), as `"notFound"` or `"unauthorized"`.
- **`loader`** is what loads the document, for `useStateSyncLogStatus`: it gives the status
  while the document loads too.
- **Strict mode** mounts every component twice in development. The hook is made for it: the
  first document is disposed of at once, and the second one is the one you get.
- **Disposing does not commit and does not close the socket.** The socket belongs to whoever
  made it, usually one for the whole application.

A document that several pages share is better loaded once, above them, and passed down (a
context, a prop): two documents of the same `docId` in a page work, but each keeps its own
state in memory.

## Reading

### `useStateSyncLogState(doc, select?, deps?)`

Without `select` it gives the whole state, and the component renders again after every change.
With it, it gives what `select` returns, and the component renders again **only when something
`select` read is different**. What it reads is noted as it runs
([`computed`](./02-reading-state.md#computeddoc-fn-options---value)), so there is
no list of dependencies of the state to write and no equality function to give.

```tsx
function OpenCount({ doc }: { doc: StateSyncLogDoc<Board> }) {
  const open = useStateSyncLogState(
    doc,
    (board) => board.tasks.filter((task) => task.status !== "done").length
  )
  return <span>{open} open</span>
}
```

| An edit that changes | `OpenCount` |
| --- | --- |
| The title of a task | Does not render, and `select` does not run |
| The theme in `settings` | Does not render, and `select` does not run |
| The status of a task, from `"todo"` to `"doing"` | `select` runs, the count is the same: does not render |
| The status of a task, to `"done"` | Renders |

What `select` returns is plain data: an object of the state is the object itself, the one
`getState()` holds, so `React.memo` on a row skips the rows an edit did not touch.

#### `deps`: a selector that uses props

A `select` written inside the component is another function in every render, so it runs in
every render (and only then: not for edits elsewhere). When it makes a list or an object, that
is a new one each time. Give `deps`, as to `useMemo`, to say when it really is another one:

```tsx
function TaskTitle({ doc, id }: { doc: StateSyncLogDoc<Board>; id: string }) {
  const task = useStateSyncLogState(doc, (board) => board.tasks.find((item) => item.id === id), [id])
  return <span>{task?.title}</span>
}
```

`select` must depend only on the state and on what is in `deps`. It may use
[computed values](./02-reading-state.md#computeddoc-fn-options---value): the component then renders
again only when their value is another one.

#### Several documents

With a list of documents, `select` gets one state each, and the component follows each of them
for what was read of it.

```tsx
function Owners({ boardDoc, usersDoc }: Props) {
  const owners = useStateSyncLogState([boardDoc, usersDoc], (board, users) =>
    board.tasks
      .filter((task) => task.status !== "done")
      .map((task) => users.byId[task.owner]?.name)
  )
  return <span>{owners.join(", ")}</span>
}
```

| An edit that changes | `Owners` |
| --- | --- |
| The title of a task, in the board | Does not render |
| The color of a user, in the users | Does not render |
| The name of the owner of an open task | Renders |

#### A component that is given an item

A [lens](./02-reading-state.md#lensdoc-locate-statesyncloglens) (or any computed value) may be given in
place of the document. A component then takes the item it is about, and not where it is, to
read it and to edit it:

```tsx
import { draft, lens, type StateSyncLogLens, update } from "state-sync-log"

function TaskRow({ task }: { task: StateSyncLogLens<Task | undefined> }) {
  // renders again when the title of that task changes, and for nothing else
  const title = useStateSyncLogState(task, (task) => task?.title)
  return (
    <input
      value={title ?? ""}
      onChange={(event) =>
        update(() => {
          draft(task).title = event.target.value
        })
      }
    />
  )
}

// the parent makes the lens once for each task, and knows where the task is
function TaskById({ doc, id }: { doc: StateSyncLogDoc<Board>; id: string }) {
  const task = useMemo(
    () => lens(doc, (board) => board.tasks.find((item) => item.id === id)),
    [doc, id]
  )
  return <TaskRow task={task} />
}
```

### `useStateSyncLogStatus(doc): StateSyncLogStatus`

The [status](./02-reading-state.md#status) of a document, or of the `loader` of
`useStateSyncLogDoc` (then it is `null` in the first render). The status is the same object
while nothing in it changes.

```tsx
function StatusBar({ doc }: { doc: StateSyncLogDoc<Board> }) {
  const status = useStateSyncLogStatus(doc)
  if (status.stopped) {
    return <span>Stopped: {status.stopped.reason}</span>
  }
  return <span>{status.pendingTxs > 0 ? "Saving…" : status.connection}</span>
}
```

It changes with every edit (`pendingTxs`), so read it in the small component that shows it, not
at the top of the page.

## Editing

Edits need no hook: call `update` from an event handler. The state changes at once and the
components that read what changed render again.

```tsx
function TaskRow({ task, doc }: { task: Task; doc: StateSyncLogDoc<Board> }) {
  const start = () => {
    const mine = draft(doc).tasks.find((item) => item.id === task.id)
    if (mine) {
      mine.status = "doing"
    }
  }
  // whether the rules would take it, as the state is now
  const allowed = useStateSyncLogState(doc, () => check(start) === null)
  return (
    <li>
      {task.title}
      <button type="button" disabled={!allowed} onClick={() => update(start)}>
        Start
      </button>
    </li>
  )
}
```

`check` counts as reading the whole state, so that selector runs after every change, which
is what a check needs, and the row renders again only when the answer is another one.

An edit that the log rejects later is told through
[`subscribeTxRejected`](./05-life-of-an-edit.md), in an effect:

```tsx
useEffect(
  () => doc.subscribeTxRejected((event) => showToast(`Not applied: ${event.reason}`)),
  [doc]
)
```

## The ephemeral state

What [`ephemeralState`](./13-ephemeral-state.md) gives has `getState` and `subscribe`, so
`useStateSyncLogState` takes it as it takes a document, with nothing else to install. Who is
here, with one avatar per user:

```tsx
import { ephemeralState } from "state-sync-log/ephemeral"

const usersOf = (doc: StateSyncLogDoc<Board>) => ephemeralState<User>(doc, "users")

// a cursor that moves does not even tell it
function Avatars({ doc, me }: { doc: StateSyncLogDoc<Board>; me: User }) {
  useEffect(() => {
    const { setLocal } = usersOf(doc)
    setLocal(me)
    return () => setLocal(null)
  }, [doc, me])
  const users = useStateSyncLogState(usersOf(doc), ({ peers }) => [
    ...new Map(peers.map(({ value }) => [value.id, value])).values(),
  ])
  return users.map((user) => <Avatar key={user.id} user={user} />)
}
```

Calling `usersOf(doc)` in each render is fine: while the key is in use it is the same object,
and otherwise one that shows the same. The effect is the one component that calls `setLocal`
for the key: in Strict Mode, its cleanup and the next run happen in the same task, so the
others never see the user leave. Two tabs of one user are two sessions with the same `id`,
hence the `Map`.

## Vite

Nothing to configure: the library is ESM with no side effects, and what needs Node
(`state-sync-log/sqlite`) is a separate entry that a page never imports. Every other entry works
in a page (`state-sync-log/protocol` is for a transport of your own).

### Hot reload

- **A document loaded with `useStateSyncLogDoc`** needs nothing: React keeps the component, and
  the document with it, across an edit of the file.
- **A document or a socket made at the top of a module** is made again each time that module
  is replaced, and the old one goes on living. Dispose of it:

```ts
export const socket = new StateSyncLogWebSocketClient({ url })

if (import.meta.hot) {
  import.meta.hot.dispose(() => socket.close())
}
```

### A new deploy

A page that stays open across a deploy that raises the
[version](./09-versions.md) stops with `"versionRequired"`. The new build has other file names,
so loading the page again is all it takes:

```tsx
function ReloadOnNewVersion({ doc }: { doc: StateSyncLogDoc<Board> }) {
  const reason = useStateSyncLogStatus(doc).stopped?.reason
  useEffect(() => {
    if (reason === "versionRequired" || reason === "historyReplaced") {
      location.reload()
    }
  }, [reason])
  return null
}
```

Pending edits are kept in local persistence, if the document has one, and are sent by the page
that loads next.
