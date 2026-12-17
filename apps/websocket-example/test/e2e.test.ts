import { afterEach, beforeEach, expect, it } from "vitest"
import { WebSocket } from "ws"
import { startServer } from "../src/server"
import {
  connectToServer,
  createTodoList,
  deleteTodoList,
  openTodoList,
  type TodoListOptions,
  type TodoSocket,
} from "../src/todoList"
import { archiveDoneTodos } from "../src/todoState"

let server: Awaited<ReturnType<typeof startServer>>
let host: string
const open: { close(): void }[] = []
const retry = () => 20

beforeEach(async () => {
  server = await startServer(0)
  host = `localhost:${server.port}`
})

afterEach(async () => {
  for (const list of open.splice(0)) list.close()
  await server.close()
})

/** A socket of its own, unless `options.socket` gives one to share. */
async function openAs(
  user: "alice" | "bob",
  docId: string,
  options: Partial<TodoListOptions> = {}
) {
  const messages: string[] = []
  const socket = options.socket ?? connect(`token-of-${user}`)
  const list = await openTodoList(docId, {
    showMessage: (text) => messages.push(text),
    ...options,
    socket,
  })
  open.push(list)
  return {
    ...list,
    messages,
    texts: () => list.doc.getState().todos.map((todo) => todo.text),
  }
}

function connect(token: string): TodoSocket {
  const todoSocket = connectToServer(host, token, retry)
  open.push(todoSocket)
  return todoSocket
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(condition()).toBe(true)
}

it("shares a list between a writer and a reader", async () => {
  const docId = await createTodoList(host, "token-of-alice")
  const alice = await openAs("alice", docId)
  const bob = await openAs("bob", docId)

  alice.addTodo("buy bread")
  alice.addTodo("call mum")
  expect(alice.texts()).toEqual(["buy bread", "call mum"]) // at once, before the server answers
  await until(() => bob.texts().length === 2)
  expect(bob.texts()).toEqual(["buy bread", "call mum"])

  // the rule fails locally, and a reader cannot even try
  alice.addTodo("   ")
  expect(alice.messages).toEqual(["That text is not valid"])
  // nobody told bob's client that he is a reader: it learnt it from the server
  expect(bob.doc.getStatus().readOnly).toBe(true)
  expect(alice.doc.getStatus().readOnly).toBe(false)
  expect(() => bob.addTodo("mine")).toThrow(expect.objectContaining({ code: "readOnly" }))

  // a second writer session on other code paths: the bot
  alice.toggleTodo(alice.doc.getState().todos[0].id)
  await alice.doc.whenSynced()
  const bot = await openAs("alice", docId, { autoCommit: false })
  expect(archiveDoneTodos(bot.doc)).toBe(1)
  await bot.doc.whenSynced()
  await bot.doc.commit()
  await until(() => bob.texts().length === 1)
  expect(alice.texts()).toEqual(["call mum"])

  // what the server can export without any client or validator
  const exported = await fetch(`http://${host}/docs/${docId}?token=token-of-bob`)
  expect(await exported.json()).toMatchObject({
    state: { todos: [{ text: "call mum" }] },
    entriesBehind: 0,
  })
})

it("edits the text of a todo, and rejects an edit made on a text that changed", async () => {
  const docId = await createTodoList(host, "token-of-alice")
  const phone = await openAs("alice", docId)
  const laptop = await openAs("alice", docId)
  phone.addTodo("buy bread")
  await until(() => laptop.texts().length === 1)
  const id = phone.doc.getState().todos[0].id

  phone.editTodoText(id, "buy brown bread")
  await until(() => laptop.texts()[0] === "buy brown bread")
  expect(laptop.doc.getState().todos[0].done).toBe(false)

  // the same text edited on both before either sees the other's edit: one of them is rejected
  laptop.editTodoText(id, "buy brown bread and milk")
  phone.editTodoText(id, "buy rye bread")
  await until(() => phone.messages.length + laptop.messages.length === 1)
  await until(() => phone.texts()[0] === laptop.texts()[0])
  const kept = phone.messages.length === 1 ? "buy brown bread and milk" : "buy rye bread"
  expect(phone.texts()).toEqual([kept])
  expect([...phone.messages, ...laptop.messages]).toEqual([
    "One of your changes could not be applied (opError)",
  ])

  // an empty text breaks the rule, here, before anything is sent
  phone.editTodoText(id, " ")
  expect(phone.messages.at(-1)).toBe("That text is not valid")
})

it("carries every list of a client over one socket", async () => {
  const first = await createTodoList(host, "token-of-alice")
  const second = await createTodoList(host, "token-of-bob")
  const alice = connect("token-of-alice")
  // opened at once, before the socket is up
  const [hers, his] = await Promise.all([
    openAs("alice", first, { socket: alice }),
    openAs("alice", second, { socket: alice }),
  ])
  const bob = await openAs("bob", second)
  await until(() => server.socketCount() === 2)

  hers.addTodo("in my list")
  bob.addTodo("in his list")
  await until(() => his.texts().length === 1)
  await hers.doc.whenSynced()
  expect(hers.texts()).toEqual(["in my list"])
  expect(his.texts()).toEqual(["in his list"])
  expect(server.socketCount()).toBe(2) // hers and his, not one per list

  // one socket drops: both of her lists go offline and come back
  server.dropSockets()
  await until(() => hers.doc.getStatus().connection === "offline")
  await until(() => his.doc.getStatus().connection === "offline")
  bob.addTodo("while she was away")
  await until(() => his.texts().length === 2)
  await until(() => hers.doc.getStatus().connection === "live")
})

it("keeps working through a dropped socket", async () => {
  const docId = await createTodoList(host, "token-of-alice")
  const alice = await openAs("alice", docId)
  const bob = await openAs("bob", docId)

  server.dropSockets()
  await until(() => alice.doc.getStatus().connection === "offline")
  alice.addTodo("written offline")
  expect(alice.texts()).toEqual(["written offline"])

  // both reconnect by themselves and catch up
  await until(() => bob.texts().length === 1)
  await alice.doc.whenSynced()
  expect(alice.doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
})

it("keeps what is written while the server is down, and sends it once it is back", async () => {
  const docId = await createTodoList(host, "token-of-alice")
  const alice = await openAs("alice", docId)
  const bob = await openAs("bob", docId)
  alice.addTodo("before")
  await until(() => bob.texts().length === 1)

  // the process stops: every socket goes, and nothing answers on the port
  const { port, data } = server
  await server.close()
  await until(() => alice.doc.getStatus().connection === "offline")
  await until(() => bob.doc.getStatus().connection === "offline")
  alice.addTodo("while it was down")
  expect(alice.texts()).toEqual(["before", "while it was down"])
  expect(alice.doc.getStatus().pendingTxs).toBe(1)

  // it starts again on the same port, on the same database; the clients find it by themselves
  server = await startServer(port, data)
  await until(() => bob.texts().length === 2)
  await alice.doc.whenSynced()
  expect(alice.doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
  expect(bob.texts()).toEqual(["before", "while it was down"])

  // the server has it, not only the clients
  const late = await openAs("bob", docId)
  expect(late.texts()).toEqual(["before", "while it was down"])
})

it("refuses a stranger and tells everyone about a deletion", async () => {
  const docId = await createTodoList(host, "token-of-alice")
  // the server tells the document, which stops: no waiting, no retries
  const stranger = connect("nobody")
  await expect(openTodoList(docId, { socket: stranger })).rejects.toMatchObject({
    code: "unauthorized",
  })
  await expect(
    openTodoList("no-such-list", { socket: connect("token-of-alice") })
  ).rejects.toThrow()

  const alice = await openAs("alice", docId)
  const bob = await openAs("bob", docId)
  await deleteTodoList(host, "token-of-bob", docId) // not his to delete
  alice.addTodo("still here")
  await until(() => bob.texts().length === 1)

  await deleteTodoList(host, "token-of-alice", docId)
  await until(() => bob.doc.getStatus().stopped?.reason === "documentDeleted")
  await until(() => alice.doc.getStatus().stopped?.reason === "documentDeleted")
})

it("closes the socket of a client that stops answering, and no other", async () => {
  await server.close()
  server = await startServer(0, undefined, 50)
  host = `localhost:${server.port}`
  const alice = await openAs("alice", await createTodoList(host, "token-of-alice"))

  const gone = new WebSocket(`ws://${host}/sync?token=token-of-bob`, { autoPong: false })
  let closed = false
  gone.on("close", () => {
    closed = true
  })
  await until(() => server.socketCount() === 2)
  await until(() => closed)

  await new Promise((r) => setTimeout(r, 200)) // several more pings
  expect(server.socketCount()).toBe(1)
  expect(alice.doc.getStatus().connection).toBe("live")
})

it("shows each user the cursors of the others, and takes them away when they leave", async () => {
  const docId = await createTodoList(host, "token-of-alice")
  const seenByBob: unknown[] = []
  const seenByAlice: unknown[] = []
  const alice = await openAs("alice", docId, {
    renderCursors: (cursors) => seenByAlice.push(cursors.map(({ value }) => value)),
  })
  const bob = await openAs("bob", docId, {
    renderCursors: (cursors) => seenByBob.push(cursors.map(({ value }) => value)),
  })

  alice.moveCursor("alice", 10, 20)
  await until(() => JSON.stringify(seenByBob.at(-1)) === '[{"user":"alice","x":10,"y":20}]')
  // a reader shows his too, and nobody sees their own
  bob.moveCursor("bob", 5, 5)
  await until(() => JSON.stringify(seenByAlice.at(-1)) === '[{"user":"bob","x":5,"y":5}]')

  alice.hideCursor()
  await until(() => JSON.stringify(seenByBob.at(-1)) === "[]")
  alice.moveCursor("alice", 30, 40)
  await until(() => JSON.stringify(seenByBob.at(-1)) === '[{"user":"alice","x":30,"y":40}]')
  // closing the list says goodbye: gone at once, not after a wait
  alice.close()
  await until(() => JSON.stringify(seenByBob.at(-1)) === "[]")
})

it("rejects instead of hanging when its port is already in use", async () => {
  await expect(startServer(server.port, undefined, 10)).rejects.toThrow(/EADDRINUSE/)
}, 2_000)
