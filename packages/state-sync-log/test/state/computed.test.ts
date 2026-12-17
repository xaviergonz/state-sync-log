import { describe, expect, it } from "vitest"
import {
  check,
  computed,
  draft,
  failValidation,
  type StateSyncLogComputed,
  StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"

type Task = { id: string; title: string; done: boolean; owner: string }
type Board = { name: string; tasks: Task[]; byId: Record<string, Task> }
type Users = { byId: Record<string, { name: string; color: string }> }

async function open() {
  const store = new StateSyncLogStore()
  const tasks: Task[] = [
    { id: "a", title: "bread", done: false, owner: "u1" },
    { id: "b", title: "milk", done: true, owner: "u2" },
  ]
  const boardDoc = await store.createDoc<Board>({
    initialState: { name: "home", tasks, byId: { a: tasks[0] } },
  })
  const usersDoc = await store.createDoc<Users>({
    initialState: {
      byId: { u1: { name: "Ann", color: "red" }, u2: { name: "Bob", color: "blue" } },
    },
  })
  return {
    doc: await StateSyncLogDoc.load<Board>({ connection: boardDoc.createConnection() }),
    users: await StateSyncLogDoc.load<Users>({ connection: usersDoc.createConnection() }),
  }
}

/** A computed value of the board, and how many times its function ran. */
function counted<Value>(
  doc: StateSyncLogDoc<Board>,
  fn: (board: Board) => Value,
  equals?: (a: Value, b: Value) => boolean
) {
  const counter = { runs: 0 }
  const get = computed(
    doc,
    (board) => {
      counter.runs++
      return fn(board)
    },
    { equals }
  )
  return { get, counter }
}

describe("computed", () => {
  it("runs again only when something it read of the document is different", async () => {
    const { doc } = await open()
    const { get, counter } = counted(doc, (board) =>
      board.tasks.filter((task) => !task.done).map((task) => task.id)
    )

    const first = get()
    expect(first).toEqual(["a"])
    expect(get()).toBe(first)
    expect(counter.runs).toBe(1)

    update(() => {
      const root = draft(doc)
      root.name = "office"
      root.tasks[0].title = "rye bread"
    })
    // neither the name nor a title was read
    expect(get()).toBe(first)
    expect(counter.runs).toBe(1)

    update(() => {
      draft(doc).tasks[1].done = false
    })
    expect(get()).toEqual(["a", "b"])
    expect(counter.runs).toBe(2)
  })

  it("follows every document it is given, each for what was read of it", async () => {
    const { doc, users } = await open()
    let runs = 0
    const get = computed([doc, users], (board, people) => {
      runs++
      return board.tasks.map((task) => `${task.title}: ${people.byId[task.owner].name}`)
    })
    expect(get()).toEqual(["bread: Ann", "milk: Bob"])

    update(() => {
      draft(users).byId.u1.color = "green"
    })
    update(() => {
      draft(doc).tasks[0].done = true
    })
    expect(get()).toEqual(["bread: Ann", "milk: Bob"])
    expect(runs).toBe(1)

    update(() => {
      draft(users).byId.u2.name = "Bo"
    })
    expect(get()).toEqual(["bread: Ann", "milk: Bo"])
    update(() => {
      draft(doc).tasks[0].title = "rye"
    })
    expect(get()).toEqual(["rye: Ann", "milk: Bo"])
    expect(runs).toBe(3)
  })

  it("gives the state itself to whoever asks the document inside it", async () => {
    const { doc } = await open()
    const state = doc.getState()
    expect(computed(doc, (board) => doc.getState() === state && board.name)()).toBe("home")
  })

  it("gives the objects of the state, not views of them", async () => {
    const { doc } = await open()
    const state = doc.getState()

    expect(computed(doc, (board) => board.tasks[0])()).toBe(state.tasks[0])
    expect(computed(doc, (board) => board)()).toBe(state)
    const made = computed(doc, (board) => {
      return {
        first: board.tasks[0],
        rest: [board.tasks[1], { inner: board.byId }],
        count: board.tasks.length,
      }
    })()
    expect(made.first).toBe(state.tasks[0])
    expect(made.rest[0]).toBe(state.tasks[1])
    expect((made.rest[1] as { inner: Board["byId"] }).inner).toBe(state.byId)
    expect(made.count).toBe(2)
  })

  it("takes an object of the state it returns as read whole", async () => {
    const { doc } = await open()
    // it reads the length, and returns the list: a change inside the list is a change of the value
    const { get, counter } = counted(doc, ({ tasks }) => {
      return tasks.length > 0 ? tasks : null
    })

    expect(get()).toBe(doc.getState().tasks)
    update(() => {
      draft(doc).name = "office"
    })
    expect(get()).toBe(doc.getState().tasks)
    expect(counter.runs).toBe(1)

    update(() => {
      draft(doc).tasks[1].title = "oat milk"
    })
    expect(get()).toBe(doc.getState().tasks)
    expect(counter.runs).toBe(2)
  })

  it("sees keys that are added, removed and asked about", async () => {
    const { doc } = await open()
    const ids = counted(doc, (board) => Object.keys(board.byId))
    const hasB = counted(doc, (board) => "b" in board.byId)

    expect(ids.get()).toEqual(["a"])
    expect(hasB.get()).toBe(false)

    update(() => {
      draft(doc).byId.a.title = "rye bread"
    })
    ids.get()
    hasB.get()
    expect([ids.counter.runs, hasB.counter.runs]).toEqual([1, 1])

    update(() => {
      draft(doc).byId.b = { id: "b", title: "milk", done: true, owner: "u2" }
    })
    expect(ids.get()).toEqual(["a", "b"])
    expect(hasB.get()).toBe(true)

    update(() => {
      draft(doc).byId.c = { id: "c", title: "eggs", done: true, owner: "u1" }
    })
    expect(ids.get()).toEqual(["a", "b", "c"])
    expect(hasB.get()).toBe(true)
    expect([ids.counter.runs, hasB.counter.runs]).toEqual([3, 2])
  })

  it("depends on the value of a computed value it uses, not on what that one read", async () => {
    const { doc } = await open()
    const openCount = counted(doc, (board) => board.tasks.filter((task) => !task.done).length)
    const summary = counted(doc, (board) => `${board.name}: ${openCount.get()}`)
    const runs = () => [openCount.counter.runs, summary.counter.runs]

    expect(summary.get()).toBe("home: 1")
    expect(runs()).toEqual([1, 1])

    update(() => {
      draft(doc).tasks[0].title = "rye bread"
    })
    expect(summary.get()).toBe("home: 1")
    expect(runs()).toEqual([1, 1])

    // one is done and another one is not any more: as many as before
    update(() => {
      const root = draft(doc)
      root.tasks[0].done = true
      root.tasks[1].done = false
    })
    expect(summary.get()).toBe("home: 1")
    expect(runs()).toEqual([2, 1])

    update(() => {
      draft(doc).tasks[0].done = false
    })
    expect(summary.get()).toBe("home: 2")
    expect(runs()).toEqual([3, 2])

    // what the outer one read itself
    update(() => {
      draft(doc).name = "office"
    })
    expect(summary.get()).toBe("office: 2")
    expect(runs()).toEqual([3, 3])
  })

  it("gives the object a computed value it uses gave, which changes when anything in it does", async () => {
    const { doc } = await open()
    const firstTask = computed(doc, (board) => board.tasks[0])
    let runs = 0
    // of no document itself: of that computed value alone
    const title = computed(() => {
      runs++
      return firstTask().title
    })

    expect(title()).toBe("bread")
    update(() => {
      draft(doc).tasks[1].title = "oat milk"
    })
    expect(title()).toBe("bread")
    expect(runs).toBe(1)
    update(() => {
      draft(doc).tasks[0].title = "rye bread"
    })
    expect(title()).toBe("rye bread")
  })

  it("is made from another computed value, following what it reads of what that one gives", async () => {
    const { doc } = await open()
    const taskOf = (id: string) =>
      computed(doc, (board) => board.tasks.find((task) => task.id === id))
    const task = taskOf("b")
    let runs = 0
    const title = computed(task, (found) => {
      runs++
      return found?.title
    })

    expect(title()).toBe("milk")
    update(() => {
      draft(doc).tasks[0].title = "rye bread"
    })
    // another task, and then something else of this one
    update(() => {
      draft(doc).tasks[1].done = false
    })
    expect(title()).toBe("milk")
    expect(runs).toBe(1)

    update(() => {
      draft(doc).tasks[1].title = "oat milk"
    })
    expect(title()).toBe("oat milk")

    // the same task, at another place
    update(() => {
      draft(doc).tasks.unshift({ id: "c", title: "eggs", done: false, owner: "u1" })
    })
    expect(title()).toBe("oat milk")
    expect(runs).toBe(2)

    update(() => {
      draft(doc).tasks.splice(2, 1)
    })
    expect(title()).toBe(undefined)
    expect(runs).toBe(3)
  })

  it("takes documents and computed values together, and values that are not objects", async () => {
    const { doc, users } = await open()
    const openCount = computed(doc, (board) => board.tasks.filter((task) => !task.done).length)
    let runs = 0
    const text = computed([openCount, users], (count, people) => {
      runs++
      return `${count} for ${people.byId.u1.name}`
    })
    expect(text()).toBe("1 for Ann")
    update(() => {
      draft(doc).tasks[0].title = "rye bread"
    })
    update(() => {
      draft(users).byId.u1.color = "green"
    })
    expect(text()).toBe("1 for Ann")
    expect(runs).toBe(1)
    update(() => {
      draft(doc).tasks[1].done = false
    })
    expect(text()).toBe("2 for Ann")
  })

  it("refuses a function that is not a computed value as what it is made from", () => {
    const notComputed = (() => ({ a: 1 })) as unknown as StateSyncLogComputed<object>
    expect(() => computed(notComputed, (value) => value)()).toThrow(TypeError)
  })

  it("gives the value of before when a run gives one that `equals` it", async () => {
    const { doc } = await open()
    const { get, counter } = counted(
      doc,
      (board) => board.tasks.filter((task) => task.done).map((task) => task.id),
      (a, b) => a.length === b.length && a.every((id, i) => id === b[i])
    )
    const first = get()
    update(() => {
      draft(doc).tasks.push({ id: "c", title: "eggs", done: false, owner: "u1" })
    })
    expect(get()).toBe(first)
    expect(counter.runs).toBe(2)
    update(() => {
      draft(doc).tasks[0].done = true
    })
    expect(get()).toEqual(["a", "b"])
  })

  it("with no sources, takes `equals` after its function", async () => {
    const { doc } = await open()
    const titles = computed(doc, (board) => board.tasks.map((task) => task.title))
    let runs = 0
    const long = computed(
      () => {
        runs++
        return titles().filter((title) => title.length > 4)
      },
      { equals: (a, b) => a.join() === b.join() }
    )
    const first = long()
    expect(first).toEqual(["bread"])
    update(() => {
      draft(doc).tasks[1].title = "oat"
    })
    expect(long()).toBe(first)
    expect(runs).toBe(2)
  })

  it("depends on all of the state when it asks the document to check an edit", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<{ items: string[]; note: string }>({
      initialState: { items: [], note: "" },
    })
    const doc = await StateSyncLogDoc.load<{ items: string[]; note: string }>({
      connection: storeDoc.createConnection(),
      validate: (state) => {
        if (state.items.length > 1) failValidation("at most one")
      },
    })
    let runs = 0
    const canAdd = computed(doc, (state) => {
      runs++
      // what it reads itself is not all that the answer depends on
      return state.note.length >= 0 && check(() => void draft(doc).items.push("x")) === null
    })
    expect(canAdd()).toBe(true)
    update(() => {
      draft(doc).note = "hello"
    })
    expect(canAdd()).toBe(true)
    update(() => {
      draft(doc).items.push("x")
    })
    expect(canAdd()).toBe(false)
    expect(runs).toBe(3)
  })

  it("does not follow the synced state, nor what it reads of no document", async () => {
    const { doc } = await open()
    let outside = 1
    const { get, counter } = counted(
      doc,
      (board) => board.tasks.length * 0 + doc.getSyncedState().name.length + outside
    )
    expect(get()).toBe(5)
    outside = 2
    update(() => {
      draft(doc).name = "office"
    })
    await doc.whenSynced()
    expect(get()).toBe(5)
    expect(counter.runs).toBe(1)
  })

  it("gives the value of before a run that threw when the next one `equals` it", async () => {
    const { doc } = await open()
    const get = computed(
      doc,
      (board) => {
        if (board.name === "") {
          throw new Error("no name")
        }
        return board.tasks.map((task) => task.id)
      },
      { equals: (a, b) => a.join() === b.join() }
    )
    const first = get()
    update(() => {
      draft(doc).name = ""
    })
    expect(get).toThrow("no name")
    update(() => {
      draft(doc).name = "office"
    })
    expect(get()).toBe(first)
  })

  it("does not keep the value of a run that threw", async () => {
    const { doc } = await open()
    let fail = true
    const get = computed(doc, (board) => {
      if (fail) throw new Error("not yet")
      return board.name
    })
    expect(get).toThrow("not yet")
    fail = false
    expect(get()).toBe("home")
  })
})
