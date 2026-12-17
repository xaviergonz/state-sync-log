import { expect, it, vi } from "vitest"
import {
  draft,
  expectUnchanged,
  failValidation,
  isStateSyncLogError,
  keyedList,
  memoValidation,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
  type StateSyncLogValidate,
  setList,
  update,
} from "../src/index"
import { StateSyncLogProtocolClient, StateSyncLogProtocolServer } from "../src/protocol"

type Task = { id: string; title: string; status: "todo" | "doing" | "done" }
type Board = { tasks: Task[]; tags?: string[]; settings?: { theme?: string } }

it("the README quick start does what it says", async () => {
  const validate = (board: Board) => {
    if (board.tasks.filter((task) => task.status === "doing").length > 3) {
      failValidation("at most 3 tasks in doing")
    }
    if (board.tasks.some((task) => task.title.trim() === "")) failValidation("a task needs a title")
  }

  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Board>({ initialState: { tasks: [] } })
  const alice = await StateSyncLogDoc.load<Board>({
    connection: storeDoc.createConnection(),
    validate,
  })
  const bob = await StateSyncLogDoc.load<Board>({
    connection: storeDoc.createConnection(),
    validate,
  })

  update(() => {
    draft(alice).tasks.push({ id: "t1", title: "Write the docs", status: "doing" })
  })
  expect(alice.getState().tasks.length).toBe(1)
  await alice.whenSynced()
  expect(bob.getState().tasks[0].title).toBe("Write the docs")
  expect(() =>
    update(() => {
      draft(alice).tasks.push({ id: "t2", title: "   ", status: "todo" })
    })
  ).toThrow(expect.objectContaining({ code: "validation" }))
  expect(new StateSyncLogError("validation")).toBeInstanceOf(Error)
  try {
    update(() => {
      draft(alice).tasks.push({ id: "t2", title: "", status: "todo" })
    })
    expect.unreachable()
  } catch (error) {
    expect(isStateSyncLogError(error, "validation")).toBe(true)
    expect(isStateSyncLogError(error, "opError", "readOnly")).toBe(false)
    expect(isStateSyncLogError(new Error("other"))).toBe(false)
  }
  expect(alice.getStatus().readOnly).toBe(false)
  const committed = (await storeDoc.readCommittedState<Board>()).state
  expect(committed).toEqual({ tasks: [] })

  alice.emit([
    { kind: "set", path: [], key: "tags", value: ["old"] },
    { kind: "set", path: [], key: "settings", value: { theme: "dark" } },
  ])
  alice.emit([
    { kind: "set", path: ["tasks", 0], key: "status", value: "done" },
    { kind: "delete", path: ["settings"], key: "theme" },
    { kind: "addToSet", path: ["tags"], value: "urgent" },
    { kind: "deleteFromSet", path: ["tags"], value: "old" },
    { kind: "expect", path: ["tasks", 0, "id"], value: "t1" },
    { kind: "splice", path: ["tasks"], index: 0, deleteCount: 1, inserts: [] },
  ])
  await alice.commit()
  expect(bob.getState()).toEqual({ tasks: [], tags: ["urgent"], settings: {} })

  // the same, from a recipe
  for (const id of ["t3", "t4", "t5"]) {
    update(() => {
      draft(alice).tasks.push({ id, title: id, status: "todo" })
    })
  }
  await alice.whenSynced()
  await vi.waitFor(() => expect(bob.getState().tasks.length).toBe(3))
  // Bob removes the first task while Alice, who has not seen that yet, archives the third
  update(() => {
    draft(bob).tasks.splice(0, 1)
  })
  const rejected: string[] = []
  alice.subscribeTxRejected((event) => rejected.push(event.reason))
  update(() => {
    const board = draft(alice)
    expectUnchanged(() => board.tasks[2].id)
    board.tasks.splice(2, 1)
    setList(board.tags as string[]).add("archived")
  })
  await Promise.all([bob.whenSynced(), alice.whenSynced()])
  await vi.waitFor(() => expect(rejected).toEqual(["opError"]))
  // without the expectation, position 2 would have been out of range or another task
  expect(alice.getState().tasks.map((task) => task.id)).toEqual(["t4", "t5"])
  expect(alice.getState().tags).toEqual(["urgent"])
  // by key
  update(() => {
    draft(bob).tasks.unshift({ id: "t9", title: "first", status: "todo" })
  })
  update(() => {
    const tasks = keyedList(draft(alice).tasks, "id")
    const task = tasks.get("t5")
    if (task) task.title = "New title"
    tasks.remove("t4")
    tasks.insertAfter("t5", { id: "t6", title: "t6", status: "todo" })
  })
  await Promise.all([bob.whenSynced(), alice.whenSynced()])
  await vi.waitFor(() => expect(bob.getState()).toEqual(alice.getState()))
  expect(alice.getState().tasks.map((task) => `${task.id} ${task.title}`)).toEqual([
    "t9 first",
    "t5 New title",
    "t6 t6",
  ])
  alice.emit([
    { kind: "set", path: ["tasks", { id: "t6" }], key: "title", value: "raw" },
    { kind: "splice", path: ["tasks"], index: { id: "t9" }, deleteCount: 1, inserts: [] },
    {
      kind: "splice",
      path: ["tasks"],
      index: { after: { id: "t6" } },
      deleteCount: 0,
      inserts: [{ id: "t7", title: "t7", status: "todo" }],
    },
  ])
  expect(alice.getState().tasks.map((task) => task.id)).toEqual(["t5", "t6", "t7"])
  update(() => {
    draft(alice).tasks.splice(0, 3)
  })
  await alice.commit()

  // validation snippet
  const validTask = memoValidation((task: Task) => {
    if (task.title.trim() === "") failValidation(`task ${task.id} needs a title`)
  })
  const rules: StateSyncLogValidate<Board> = (board) => {
    if (board.tasks.length > 1000) failValidation("too many tasks")
    board.tasks.forEach(validTask)
  }
  expect(rules(alice.getState(), { previous: alice.getState() })).toBeUndefined()

  // rules as memoized functions
  type Slide = { width: number; elements: { x: number }[]; dependsOn: number[] }
  type Deck = { slides: Slide[]; settings: { theme: string } }
  const fits = (el: { x: number }, slide: Slide) => el.x <= slide.width
  const hasCycles = (deps: number[][]) => deps.some((list, i) => list.includes(i))
  const validSlide = memoValidation((slide: Slide) => {
    if (!slide.elements.every((el) => fits(el, slide))) failValidation("an element is outside")
  })
  const noDependencyCycles = memoValidation((deck: Deck) => {
    if (hasCycles(deck.slides.map((slide) => slide.dependsOn))) failValidation("a cycle")
  })
  const validTheme = memoValidation((settings: Deck["settings"]) => {
    if (settings.theme === "") failValidation("no theme")
  })
  const deckRules = (deck: Deck) => {
    noDependencyCycles(deck)
    deck.slides.forEach(validSlide)
    validTheme(deck.settings)
  }
  const deckStore = await store.createDoc<Deck>({
    initialState: {
      slides: [{ width: 10, elements: [], dependsOn: [] }],
      settings: { theme: "a" },
    },
  })
  const deck = await StateSyncLogDoc.load<Deck>({
    connection: deckStore.createConnection(),
    validate: deckRules,
  })
  update(() => {
    draft(deck).slides[0].elements.push({ x: 5 })
  })
  expect(() =>
    update(() => {
      draft(deck).slides[0].elements.push({ x: 50 })
    })
  ).toThrow(expect.objectContaining({ code: "validation", message: "an element is outside" }))
  deck.dispose()

  // protocol snippet, over a pair of in-memory channels
  type Listener = (message: Uint8Array) => void
  const toServer = new Set<Listener>()
  const toClient = new Set<Listener>()
  const channelTo = (out: Set<Listener>, incoming: Set<Listener>) => ({
    send: (message: Uint8Array) =>
      queueMicrotask(() => {
        for (const listener of out) listener(message)
      }),
    onMessage: (listener: Listener) => {
      incoming.add(listener)
      return () => incoming.delete(listener)
    },
  })
  const stop = new StateSyncLogProtocolServer({
    channel: channelTo(toClient, toServer),
    store,
  })
  const link = new StateSyncLogProtocolClient({
    channel: channelTo(toServer, toClient),
    initialState: "connecting",
  })
  const connection = link.createConnection(storeDoc.docId)
  link.notifyOpen()
  const remote = await StateSyncLogDoc.load<Board>({
    connection,
    validate: rules,
  })
  update(() => {
    draft(remote).tasks.push({ id: "t3", title: "over the wire", status: "todo" })
  })
  await remote.whenSynced()
  expect(bob.getState().tasks.map((task) => task.id)).toEqual(["t3"])
  stop.dispose()
  for (const doc of [alice, bob, remote]) doc.dispose()
})
