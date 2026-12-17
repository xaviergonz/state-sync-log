// The page. Open it twice (or with ?user=bob for a reader) to see both sides.
import { isStateSyncLogError } from "state-sync-log"
import type { StateSyncLogEphemeralPeer } from "state-sync-log/ephemeral"
import { StateSyncLogIndexedDbLocalPersistence } from "state-sync-log/indexeddb"
import { type Cursor, connectToServer, createTodoList, openTodoList } from "./todoList"

const params = new URLSearchParams(location.search)
const host = params.get("server") ?? "localhost:8080"
const user = params.get("user") ?? "alice"
const token = `token-of-${user}`
const $ = <E extends HTMLElement>(selector: string) => document.querySelector<E>(selector)!

async function main() {
  if (!location.hash) {
    location.hash = await createTodoList(host, token)
  }
  const docId = location.hash.slice(1)

  // one socket for every list this page opens
  const socket = connectToServer(host, token)
  const cursorElements = new Map<
    string,
    { peer: StateSyncLogEphemeralPeer<Cursor>; element: HTMLElement }
  >()
  const list = await openTodoList(docId, {
    socket,
    persistence: new StateSyncLogIndexedDbLocalPersistence(),
    render(todos) {
      $("#todos").replaceChildren(
        ...todos.map((todo) => {
          const item = document.createElement("li")
          item.textContent = todo.text
          item.style.textDecoration = todo.done ? "line-through" : ""
          item.onclick = () => {
            if (!list.doc.getStatus().readOnly) {
              list.toggleTodo(todo.id)
            }
          }
          // a right click edits the text
          item.oncontextmenu = (event) => {
            event.preventDefault()
            if (list.doc.getStatus().readOnly) {
              return
            }
            const text = prompt("Text of the todo", todo.text)
            if (text !== null) {
              list.editTodoText(todo.id, text)
            }
          }
          return item
        })
      )
    },
    renderStatus(status) {
      // whether this user may write is the server's call: the document learns it from there,
      // and remembers it for when the list opens without the network
      $("#form").hidden = status.readOnly
      // a deploy needs newer code than this tab has, or the server was restored from a backup
      // (this document is of the data there was before): the page is loaded again
      const reason = status.stopped?.reason
      if (reason === "versionRequired" || reason === "historyReplaced") {
        location.reload()
        return
      }
      const text = reason ?? (status.pendingTxs > 0 ? "saving…" : status.connection)
      $("#status").textContent = `${user} · ${text}`
    },
    renderCursors(cursors) {
      // an element per peer, changed only when its peer object did (one per change)
      const here = new Set(cursors.map(({ sessionId }) => sessionId))
      for (const [sessionId, { element }] of cursorElements) {
        if (!here.has(sessionId)) {
          element.remove()
          cursorElements.delete(sessionId)
        }
      }
      for (const peer of cursors) {
        const shown = cursorElements.get(peer.sessionId)
        if (shown?.peer === peer) {
          continue
        }
        const element = shown?.element ?? $("#cursors").appendChild(document.createElement("div"))
        element.className = "cursor"
        element.textContent = peer.value.user
        element.style.left = `${peer.value.x}px`
        element.style.top = `${peer.value.y}px`
        cursorElements.set(peer.sessionId, { peer, element })
      }
    },
    showMessage(text) {
      $("#message").textContent = text
    },
    keepCopy(state) {
      localStorage.setItem(`copy:${docId}`, JSON.stringify(state))
    },
  })

  // what is written to this device opens after a reload, also without the server
  let writes = 0
  const showDisk = () => {
    const write = ++writes
    $("#disk").textContent = "writing to this device…"
    void list.doc.whenPersisted().then((written) => {
      if (write !== writes) {
        // a newer change is being written
        return
      }
      $("#disk").textContent = written ? "kept on this device" : "not kept on this device"
    })
  }
  list.doc.subscribe(showDisk)
  showDisk()

  // where the pointer is, for the others; a reader shows it too. Relative to the list, not to
  // the page: the list is centred, so it sits elsewhere in a window of another width
  document.onpointermove = (event) => {
    const box = $("#list").getBoundingClientRect()
    list.moveCursor(user, event.clientX - box.left, event.clientY - box.top)
  }
  document.documentElement.onpointerleave = () => list.hideCursor()

  $<HTMLFormElement>("#form").onsubmit = (event) => {
    event.preventDefault()
    const input = $<HTMLInputElement>("#text")
    list.addTodo(input.value)
    input.value = ""
  }

  // when the tab is hidden: commit now, so that whoever opens next has nothing to replay
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      list.doc.commit({ force: true }).catch(() => {})
    }
  })
}

main().catch((error) => {
  // the server said so, while opening the list
  const refused = isStateSyncLogError(error, "unauthorized")
  $("#message").textContent = refused ? "You have no access to this list" : String(error)
})
