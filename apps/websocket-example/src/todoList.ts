import {
  draft,
  editText,
  isStateSyncLogError,
  keyedList,
  reaction,
  StateSyncLogDoc,
  type StateSyncLogLocalPersistence,
  type StateSyncLogStatus,
  update,
} from "state-sync-log"
import { ephemeralState, type StateSyncLogEphemeralPeer } from "state-sync-log/ephemeral"
import { type StateSyncLogRetry, StateSyncLogWebSocketClient } from "state-sync-log/websocket"
import { type Todo, type TodoState, todoSchema } from "./todoState"

/** Where a user has the pointer over the list, shown to the others and never saved. */
export type Cursor = { user: string; x: number; y: number }

/** One socket, with all the lists of this client. */
export type TodoSocket = ReturnType<typeof connectToServer>

export type TodoListOptions = {
  socket: TodoSocket
  persistence?: StateSyncLogLocalPersistence
  autoCommit?: false
  render?: (todos: readonly Todo[]) => void
  /** The cursors of the others. Without it, this client sees none (but can show its own). */
  renderCursors?: (cursors: readonly StateSyncLogEphemeralPeer<Cursor>[]) => void
  renderStatus?: (status: StateSyncLogStatus) => void
  showMessage?: (text: string) => void
  /** Edits that will never reach the document: the last chance to keep a copy. */
  keepCopy?: (state: TodoState) => void
}

/**
 * A WebSocket that reconnects by itself. `host` is e.g. "localhost:8080". Nothing is awaited: a
 * list opened before the socket is up waits for it, or opens from its local copy.
 */
export function connectToServer(host: string, token: string, retry?: StateSyncLogRetry) {
  return new StateSyncLogWebSocketClient({ url: `ws://${host}/sync?token=${token}`, retry })
}

/** Creating does not go through the connection: it is an HTTP call the server authorizes. */
export async function createTodoList(host: string, token: string): Promise<string> {
  const initialState: TodoState = { todos: [] }
  const response = await fetch(`http://${host}/docs?token=${token}`, {
    method: "POST",
    body: JSON.stringify({ initialState }),
  })
  if (!response.ok) {
    throw new Error(`could not create the list (${response.status})`)
  }
  return ((await response.json()) as { docId: string }).docId
}

export async function deleteTodoList(host: string, token: string, docId: string): Promise<void> {
  await fetch(`http://${host}/docs/${docId}?token=${token}`, { method: "DELETE" })
}

/**
 * Used by the browser, the bot and the tests: nothing in here knows about the DOM. Rejects with
 * a `StateSyncLogError`: "unauthorized" if the server refuses this user, "notFound" if there is no
 * such list.
 */
export async function openTodoList(docId: string, options: TodoListOptions) {
  const { showMessage } = options

  const loader = StateSyncLogDoc.loader<TodoState>({
    connection: options.socket.createConnection(docId),
    ...todoSchema,
    persistence: options.persistence,
    autoCommit: options.autoCommit,
    beforeDiscardLocalChanges: (info) => {
      if (info.optimisticState !== null) {
        options.keepCopy?.(info.optimisticState)
      }
    },
  })
  // subscribed before it loads, so that what happens while loading is heard too
  const stopRejected = loader.subscribeTxRejected((event) => {
    showMessage?.(`One of your changes could not be applied (${event.reason})`)
  })
  // with a local copy this resolves without waiting for the server
  const doc = await loader.load()

  const stopRender = doc.subscribe((state) => options.render?.(state.todos))
  const stopStatus = doc.subscribeStatus((status) => options.renderStatus?.(status))
  options.render?.(doc.getState().todos)
  options.renderStatus?.(doc.getStatus())

  // over the same socket; a reader has a cursor too
  const cursors = ephemeralState<Cursor>(doc, "cursors")
  const { renderCursors } = options
  const stopCursors = renderCursors
    ? reaction(cursors, ({ peers }) => peers, renderCursors)
    : () => {}

  return {
    doc,
    addTodo(text: string) {
      try {
        update(() => {
          draft(doc).todos.push({ id: crypto.randomUUID(), text, done: false })
        })
      } catch (error) {
        // the rule fails right here, before anything is sent
        if (isStateSyncLogError(error, "validation")) {
          showMessage?.("That text is not valid")
        } else {
          throw error
        }
      }
    },
    toggleTodo(id: string) {
      update(() => {
        // by key: it toggles this todo even if others have moved the list meanwhile
        const todo = keyedList(draft(doc).todos, "id").get(id)
        if (todo) {
          todo.done = !todo.done
        }
      })
    },
    /**
     * Gives a todo another text. Only what changed is sent, and it applies to the text it was
     * made on: if someone else changed that text first, the edit is rejected (`showMessage`
     * tells) and the list shows their text. Typing in one field at once is not merged.
     */
    editTodoText(id: string, text: string) {
      try {
        update(() => {
          const todo = keyedList(draft(doc).todos, "id").get(id)
          if (todo) {
            editText(() => todo.text).set(text)
          }
        })
      } catch (error) {
        if (isStateSyncLogError(error, "validation")) {
          showMessage?.("That text is not valid")
        } else {
          throw error
        }
      }
    },
    /** Shows the others where `user` has the pointer. It can be called on every move. */
    moveCursor(user: string, x: number, y: number) {
      cursors.setLocal({ user, x, y })
    },
    hideCursor() {
      cursors.setLocal(null)
    },
    /** The socket stays: `socket.close()` closes it. The others stop seeing the cursor at once. */
    close() {
      stopRejected()
      stopRender()
      stopStatus()
      stopCursors()
      doc.dispose()
    },
  }
}
