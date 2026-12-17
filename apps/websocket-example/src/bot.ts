// A client with no interface: it comes in, removes the done todos and leaves.
//   pnpm bot <docId>
import { connectToServer, openTodoList } from "./todoList"
import { archiveDoneTodos } from "./todoState"

const docId = process.argv[2]
if (!docId) {
  throw new Error("usage: pnpm bot <docId>")
}

const socket = connectToServer(process.env.HOST ?? "localhost:8080", "token-of-alice")
const list = await openTodoList(docId, {
  socket,
  autoCommit: false, // it only commits when asked to
  showMessage: console.log,
})

const archived = archiveDoneTodos(list.doc)
await list.doc.commit() // sent, decided and committed: whoever opens next replays nothing
console.log(`archived ${archived}, ${list.doc.getState().todos.length} left`)
list.close()
socket.close()
