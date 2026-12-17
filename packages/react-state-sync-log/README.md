# react-state-sync-log

React hooks for [state-sync-log](../../README.md) documents, for React 18 and 19.

```tsx
import { useStateSyncLogDoc, useStateSyncLogState, useStateSyncLogStatus } from "react-state-sync-log"
import { draft, type StateSyncLogDoc, update } from "state-sync-log"

function BoardPage({ docId }: { docId: string }) {
  // loaded while the component is mounted, disposed of when it unmounts or docId changes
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
  return <OpenCount doc={doc} />
}

function OpenCount({ doc }: { doc: StateSyncLogDoc<Board> }) {
  // renders again only when something the selector read is different
  const open = useStateSyncLogState(
    doc,
    (board) => board.tasks.filter((task) => task.status !== "done").length
  )
  const status = useStateSyncLogStatus(doc)
  return (
    <span>
      {open} open · {status.pendingTxs > 0 ? "saving…" : status.connection}
      <button type="button" onClick={() => update(() => void draft(doc).tasks.pop())}>
        Remove the last one
      </button>
    </span>
  )
}
```

| | |
| --- | --- |
| `useStateSyncLogDoc(options, deps)` | `{ doc, error, loader }`. `options` is a function, called once per load. Works under strict mode. Disposing does not commit and does not close the socket |
| `useStateSyncLogState(doc)` | The whole state |
| `useStateSyncLogState(doc, select, deps?)` | What `select` gives. What it reads of the state is noted as it runs: an edit elsewhere neither runs it nor renders. Objects of the state come out as they are in `getState()`, so `React.memo` works on them. `deps` say when a `select` that uses props is another one |
| `useStateSyncLogState([docA, docB], select, deps?)` | The same over several documents: `select` gets one state each, and each is followed for what is read of it |
| `useStateSyncLogState(lens, select?, deps?)` | The same over a lens or a computed value of state-sync-log: for a component that is given an item, and not where it is. It edits with `draft(lens)` inside an `update` |
| `useStateSyncLogStatus(doc)` | `doc.getStatus()`, as it changes. Also takes the `loader` of `useStateSyncLogDoc`, to show the status while the document loads |
| Editing | No hook: `update(() => ...)` in an event handler |

The hooks are made of `computed`, `lens` and `reaction` of state-sync-log, which do the same
outside React. A selector may use computed values.

More, with Vite: [React and Vite](../../docs/15-react.md).
