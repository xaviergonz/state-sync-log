import { autorun, computed, configure } from "mobx"
import {
  draft,
  editText,
  failValidation,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  type StateSyncLogOp,
  StateSyncLogStore,
  sortList,
  update,
} from "state-sync-log"
import { describe, expect, it } from "vitest"
import { createStateSyncLogObservable, isStateSyncLogObservable, snapshotOf } from "../src/index"

// as an application in strict mode: any change outside an action would warn
configure({ enforceActions: "always" })

type Task = {
  id: string
  title: string
  status: "todo" | "doing" | "done"
  tags?: string[]
  meta?: Record<string, number>
}
type Board = { tasks: Task[]; settings: { theme?: string } }

const validate = (board: Board) => {
  if (board.tasks.filter((task) => task.status === "doing").length > 2) failValidation()
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

/** A connection that can be cut, as a network would. */
function cuttable(inner: StateSyncLogConnection) {
  let online = true
  const listeners = new Set<Parameters<StateSyncLogConnection["subscribe"]>[0]>()
  inner.subscribe((push) => {
    if (online) for (const listener of [...listeners]) listener(push)
  })
  const guard = <Args extends unknown[], Result>(call: (...args: Args) => Promise<Result>) => {
    return async (...args: Args): Promise<Result> => {
      if (!online) throw new StateSyncLogError("unavailable")
      const result = await call(...args)
      if (!online) throw new StateSyncLogError("unavailable")
      return result
    }
  }
  const connection: StateSyncLogConnection = {
    docId: inner.docId,
    sync: guard(inner.sync),
    commit: guard(inner.commit),
    putBlobs: guard(inner.putBlobs),
    touchBlobs: guard(inner.touchBlobs),
    getBlobs: guard(inner.getBlobs),
    append: guard(inner.append),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    joinEphemeral: (sessionId, listener) => inner.joinEphemeral(sessionId, listener),
  }
  return {
    connection,
    setOnline(value: boolean) {
      online = value
      for (const listener of [...listeners]) listener({ kind: value ? "behind" : "disconnected" })
    },
  }
}

async function setup(initialState: Board = { tasks: [], settings: {} }) {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Board>({ initialState })
  const open = async () => {
    const { connection, setOnline } = cuttable(storeDoc.createConnection())
    const doc = await StateSyncLogDoc.load<Board>({ connection, validate })
    const mirror = createStateSyncLogObservable(doc)
    // the mirror is the state, after every single change
    // a reaction that reads everything: it has to be told about every change
    let seen = ""
    const stopSeeing = autorun(() => {
      seen = JSON.stringify(mirror.state)
    })
    const stopChecking = doc.subscribe((state) => {
      expect(snapshotOf(mirror.state)).toBe(state)
      expect(JSON.parse(seen)).toStrictEqual(state)
    })
    const stopCheck = () => {
      stopSeeing()
      stopChecking()
    }
    return { doc, mirror, setOnline, stopCheck }
  }
  return { open }
}

const task = (id: string, status: Task["status"] = "todo"): Task => ({
  id,
  title: `task ${id}`,
  status,
})

describe("createStateSyncLogObservable", () => {
  it("mirrors the state and runs a reaction only for what it read", async () => {
    const { open } = await setup({ tasks: [task("a"), task("b")], settings: {} })
    const { doc, mirror } = await open()
    expect(isStateSyncLogObservable(mirror.state.tasks[0])).toBe(true)
    expect(isStateSyncLogObservable(doc.getState().tasks[0])).toBe(false)
    expect(mirror.state).toEqual(doc.getState())

    const first = mirror.state.tasks[0]
    const titles: string[] = []
    const lengths: number[] = []
    const stopTitle = autorun(() => titles.push(mirror.state.tasks[0].title))
    const stopLength = autorun(() => lengths.push(mirror.state.tasks.length))

    update(() => {
      const board = draft(doc)
      board.tasks[1].title = "other"
      board.settings.theme = "dark"
    })
    expect(titles).toEqual(["task a"])
    expect(lengths).toEqual([2])
    expect(mirror.state.settings.theme).toBe("dark")

    update(() => {
      const board = draft(doc)
      board.tasks[0].title = "renamed"
      board.tasks.push(task("c"))
      delete board.settings.theme
    })
    // one action per tx: each reaction ran once
    expect(titles).toEqual(["task a", "renamed"])
    expect(lengths).toEqual([2, 3])
    expect(mirror.state.tasks[0]).toBe(first)
    expect("theme" in mirror.state.settings).toBe(false)

    await doc.whenSynced()
    expect(titles.length).toBe(2)
    stopTitle()
    stopLength()
  })

  it("shows what other clients write, and takes back an edit the log rejects", async () => {
    const { open } = await setup({
      tasks: [task("a"), task("b"), task("c", "doing")],
      settings: {},
    })
    const alice = await open()
    const bob = await open()
    const doing: string[][] = []
    const stop = autorun(() =>
      doing.push(bob.mirror.state.tasks.filter((t) => t.status === "doing").map((t) => t.id))
    )

    // both take the last free slot at the same time
    update(() => {
      draft(alice.doc).tasks[0].status = "doing"
    })
    update(() => {
      draft(bob.doc).tasks[1].status = "doing"
    })
    expect(doing.at(-1)).toEqual(["b", "c"])
    await alice.doc.whenSynced()
    await bob.doc.whenSynced()
    await settle()

    expect(doing.at(-1)).toEqual(["a", "c"])
    expect(snapshotOf(bob.mirror.state)).toStrictEqual(snapshotOf(alice.mirror.state))
    stop()
  })

  it("shows a text edited in place as a new value, and takes back one the log rejects", async () => {
    const { open } = await setup({ tasks: [task("a"), task("b")], settings: {} })
    const alice = await open()
    const bob = await open()
    const first = bob.mirror.state.tasks[0]
    const titles: string[] = []
    const stop = autorun(() => titles.push(bob.mirror.state.tasks[0].title))

    update(() => {
      const title = editText(() => draft(alice.doc).tasks[0].title)
      title.splice(0, 0, "my ")
      title.splice(title.get().length, 0, "!")
    })
    await alice.doc.whenSynced()
    await bob.doc.whenSynced()
    await settle()
    expect(titles).toEqual(["task a", "my task a!"])
    expect(bob.mirror.state.tasks[0]).toBe(first)

    // both edit the title they see: the one the log orders second was made on another text
    update(() => {
      editText(() => draft(alice.doc).tasks[0].title).set("my task A!")
    })
    update(() => {
      editText(() => draft(bob.doc).tasks[0].title).set("my task a?")
    })
    expect(titles.at(-1)).toBe("my task a?")
    await alice.doc.whenSynced()
    await bob.doc.whenSynced()
    await settle()
    // whichever the log ordered first stays, on both
    expect(["my task A!", "my task a?"]).toContain(titles.at(-1))
    expect(alice.mirror.state.tasks[0].title).toBe(titles.at(-1))
    expect(snapshotOf(bob.mirror.state)).toStrictEqual(snapshotOf(alice.mirror.state))
    expect(bob.mirror.state.tasks[0]).toBe(first)
    stop()
  })

  it("keeps the objects that did not change when the state jumps", async () => {
    const { open } = await setup({ tasks: [task("a"), task("b"), task("c")], settings: {} })
    const alice = await open()
    const bob = await open()
    const jumps: boolean[] = []
    bob.doc.subscribe((_state, change) => jumps.push(change.getAppliedOps() === null))
    const [a, b] = bob.mirror.state.tasks
    const tasks = bob.mirror.state.tasks
    const runs: string[] = []
    // through the object: a list is one observable, whatever the index read
    const stop = autorun(() => runs.push(a.title))

    bob.setOnline(false)
    update(() => {
      const board = draft(alice.doc)
      board.tasks[1].title = "changed"
      board.tasks[1].tags = ["x"]
      board.tasks.splice(2, 1)
      board.tasks.push(task("d"), task("e"))
      board.settings.theme = "dark"
    })
    await alice.doc.commit()
    bob.setOnline(true)
    await bob.doc.whenSynced()

    expect(jumps).toContain(true)
    expect(snapshotOf(bob.mirror.state)).toBe(bob.doc.getState())
    expect(bob.mirror.state).toEqual(alice.doc.getState())
    expect(bob.mirror.state.tasks).toBe(tasks)
    expect(bob.mirror.state.tasks[0]).toBe(a)
    expect(bob.mirror.state.tasks[1]).toBe(b)
    expect(runs).toEqual(["task a"]) // nothing it read changed
    stop()
  })

  it("has an observable status and stops following on dispose", async () => {
    const { open } = await setup()
    const { doc, mirror, stopCheck } = await open()
    const pending: number[] = []
    const stop = autorun(() => pending.push(mirror.status.pendingTxs))

    update(() => {
      draft(doc).tasks.push(task("a"))
    })
    await doc.whenSynced()
    expect(pending).toEqual([0, 1, 0])
    stop()

    stopCheck()
    mirror.dispose()
    update(() => {
      draft(doc).tasks.push(task("b"))
    })
    expect(mirror.state.tasks.length).toBe(1)
    expect(mirror.status.pendingTxs).toBe(0)
  })

  it("stays equal to the document under random concurrent edits", async () => {
    let seed = 7
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    const { open } = await setup()
    const clients = [await open(), await open(), await open()]
    const online = clients.map(() => true)
    let jumps = 0
    for (const { doc } of clients) {
      doc.subscribe((_state, change) => {
        if (change.getAppliedOps() === null) jumps++
      })
    }

    for (let step = 0; step < 400; step++) {
      const index = Math.floor(random() * clients.length)
      const { doc, setOnline } = clients[index]
      const { tasks } = doc.getState()
      const at = Math.floor(random() * tasks.length)
      const roll = random()
      let ops: StateSyncLogOp[]
      if (roll < 0.3 || tasks.length === 0) {
        ops = [
          {
            kind: "splice",
            path: ["tasks"],
            index: at,
            deleteCount: 0,
            inserts: [task(`${step}`)],
          },
        ]
      } else if (roll < 0.45) {
        ops = [{ kind: "splice", path: ["tasks"], index: at, deleteCount: 1, inserts: [] }]
      } else if (roll < 0.6) {
        ops = [
          {
            kind: "set",
            path: ["tasks", at],
            key: "status",
            value: random() < 0.5 ? "doing" : "done",
          },
        ]
      } else if (roll < 0.7) {
        ops = [{ kind: "addToSet", path: ["tasks", at, "tags"], value: `t${step % 3}` }]
        if (!tasks[at].tags)
          ops.unshift({ kind: "set", path: ["tasks", at], key: "tags", value: [] })
      } else if (roll < 0.8) {
        ops = [{ kind: "set", path: ["settings"], key: "theme", value: `theme ${step}` }]
      } else if (roll < 0.85) {
        ops = [{ kind: "delete", path: ["settings"], key: "theme" }]
      } else if (roll < 0.93) {
        online[index] = !online[index]
        setOnline(online[index])
        continue
      } else {
        doc.commit().catch(() => {})
        continue
      }
      try {
        doc.emit(ops)
      } catch (error) {
        if (!(error instanceof StateSyncLogError)) throw error
      }
      if (random() < 0.4) await settle()
    }

    for (const { setOnline } of clients) setOnline(true)
    for (let round = 0; round < 3; round++) {
      await settle()
      await Promise.all(clients.map(({ doc }) => doc.whenSynced()))
    }
    const expected = clients[0].doc.getState()
    expect(jumps).toBeGreaterThan(0)
    for (const { doc, mirror } of clients) {
      expect(doc.getState()).toStrictEqual(expected)
      expect(snapshotOf(mirror.state)).toBe(doc.getState())
      expect(mirror.state).toEqual(expected)
    }
  })

  it("is the immutable state itself, read through: no copy", async () => {
    const { open } = await setup({ tasks: [task("a"), task("b")], settings: { theme: "dark" } })
    const { doc, mirror } = await open()
    const { state } = mirror

    expect(snapshotOf(state)).toBe(doc.getState())
    expect(snapshotOf(state.tasks[1])).toBe(doc.getState().tasks[1])
    expect(snapshotOf(doc.getState())).toBe(doc.getState())
    expect(snapshotOf("text")).toBe("text")

    // it looks like plain data to everything that reads
    expect(Array.isArray(state.tasks)).toBe(true)
    expect(Object.keys(state)).toEqual(Object.keys(doc.getState()))
    expect(JSON.stringify(state)).toBe(JSON.stringify(doc.getState()))
    expect({ ...state.settings }).toEqual({ theme: "dark" })
    expect(state.tasks.map((t) => t.id)).toEqual(["a", "b"])
    expect([...state.tasks].reverse()[0]).toBe(state.tasks[1])
    expect(state.tasks.find((t) => t.id === "b")).toBe(state.tasks[1])
    expect(state.tasks.at(-1)).toBe(state.tasks[1])
    expect(state.tasks[5]).toBeUndefined()
    expect("theme" in state.settings && !("other" in state.settings)).toBe(true)
    expect(state.settings.toString()).toBe("[object Object]")

    // and refuses to be written
    expect(() => {
      state.settings.theme = "light"
    }).toThrow(TypeError)
    expect(() => state.tasks.push(task("c"))).toThrow(TypeError)
    expect(() => {
      delete state.settings.theme
    }).toThrow(TypeError)
    expect(doc.getState().settings.theme).toBe("dark")
  })

  it("keeps the identity of an object that a list moves, and lets go of one that is replaced", async () => {
    const { open } = await setup({ tasks: [task("a"), task("b"), task("c")], settings: {} })
    const { doc, mirror } = await open()
    const [a, b, c] = mirror.state.tasks
    const settings = mirror.state.settings

    update(() => {
      const board = draft(doc)
      board.tasks.splice(1, 1) // b leaves
      board.tasks.unshift(task("new"))
      board.tasks[2].title = "c, renamed"
    })
    expect(mirror.state.tasks.map((t) => t.id)).toEqual(["new", "a", "c"])
    expect(mirror.state.tasks[1]).toBe(a)
    expect(mirror.state.tasks[2]).toBe(c)
    expect(c.title).toBe("c, renamed")
    // what left the document stays as it was
    expect(b.title).toBe("task b")
    expect(mirror.state.tasks.includes(b)).toBe(false)

    update(() => {
      const board = draft(doc)
      board.settings = { theme: "dark" }
      board.tasks[1] = { ...board.tasks[1], title: "another a" }
    })
    expect(mirror.state.settings).not.toBe(settings)
    expect(settings.theme).toBeUndefined()
    expect(mirror.state.tasks[1]).not.toBe(a)
    expect(a.title).toBe("task a")
    expect(mirror.state.tasks[1].title).toBe("another a")
  })

  it("keeps the identity of an object that a move takes to another position", async () => {
    const { open } = await setup({ tasks: [task("a"), task("b"), task("c")], settings: {} })
    const { doc, mirror } = await open()
    const other = await open()
    const [a, b, c] = mirror.state.tasks
    let runs = 0
    const stop = autorun(() => {
      runs++
      return c.title
    })

    // its own
    doc.emit([{ kind: "move", path: ["tasks"], from: 2, to: 0 }])
    expect(mirror.state.tasks.map((t) => t.id)).toEqual(["c", "a", "b"])
    expect(mirror.state.tasks[0]).toBe(c)
    expect(mirror.state.tasks[1]).toBe(a)
    expect(mirror.state.tasks[2]).toBe(b)

    // and the one of somebody else, to a position nobody has read yet
    await doc.whenSynced()
    await other.doc.whenSynced()
    update(() => {
      draft(other.doc).tasks.push(task("d"), task("e"))
    })
    await other.doc.whenSynced()
    await settle()
    other.doc.emit([{ kind: "move", path: ["tasks"], from: 0, to: "end" }])
    await other.doc.whenSynced()
    await settle()
    expect(doc.getState().tasks.map((t) => t.id)).toEqual(["a", "b", "d", "e", "c"])
    expect(mirror.state.tasks[4]).toBe(c)
    expect(mirror.state.tasks[0]).toBe(a)
    // whoever was reading it goes on reading the same object: nothing of it changed
    expect(runs).toBe(1)
    update(() => {
      draft(doc).tasks[4].title = "c, renamed"
    })
    expect(c.title).toBe("c, renamed")
    expect(runs).toBe(2)
    stop()
  })

  it("keeps the identity of an object that one change edits and moves", async () => {
    const { open } = await setup({ tasks: [task("a"), task("b"), task("c")], settings: {} })
    const { doc, mirror } = await open()
    const [a, b, c] = mirror.state.tasks

    doc.emit([
      { kind: "set", path: ["tasks", 0], key: "title", value: "a, renamed" },
      { kind: "move", path: ["tasks"], from: 0, to: "end" },
    ])
    expect(mirror.state.tasks.map((t) => t.id)).toEqual(["b", "c", "a"])
    expect(mirror.state.tasks[2]).toBe(a)
    expect(a.title).toBe("a, renamed")
    expect(mirror.state.tasks[0]).toBe(b)
    expect(mirror.state.tasks[1]).toBe(c)
  })

  it("keeps the identity of the objects of a list that is sorted or reversed", async () => {
    const { open } = await setup({ tasks: [task("b"), task("c"), task("a")], settings: {} })
    const { doc, mirror } = await open()
    const [b, c, a] = mirror.state.tasks

    update(() => {
      sortList(draft(doc).tasks, { by: (task) => task.id })
    })
    expect(mirror.state.tasks.map((t) => t.id)).toEqual(["a", "b", "c"])
    expect(mirror.state.tasks[0]).toBe(a)
    expect(mirror.state.tasks[1]).toBe(b)
    expect(mirror.state.tasks[2]).toBe(c)

    doc.emit([{ kind: "reverse", path: ["tasks"] }])
    expect(mirror.state.tasks.map((t) => t.id)).toEqual(["c", "b", "a"])
    expect(mirror.state.tasks[0]).toBe(c)
    expect(mirror.state.tasks[2]).toBe(a)
  })

  it("keeps the identity of an object edited and moved while offline, when what others did comes first", async () => {
    const { open } = await setup({ tasks: [task("a"), task("b"), task("c")], settings: {} })
    const { doc, mirror, setOnline } = await open()
    const other = await open()
    const [a, b] = mirror.state.tasks

    setOnline(false)
    doc.emit([
      { kind: "set", path: ["tasks", 0], key: "title", value: "a, renamed" },
      { kind: "move", path: ["tasks"], from: 0, to: "end" },
    ])
    update(() => {
      draft(other.doc).settings.theme = "dark"
    })
    await other.doc.whenSynced()
    setOnline(true)
    await doc.whenSynced()
    await settle()
    // its edit was taken back, what the other one did applied, and its edit made again
    expect(doc.getState().settings.theme).toBe("dark")
    expect(mirror.state.tasks.map((t) => t.id)).toEqual(["b", "c", "a"])
    expect(mirror.state.tasks[2]).toBe(a)
    expect(a.title).toBe("a, renamed")
    expect(mirror.state.tasks[0]).toBe(b)
  })

  it("keeps the identity of an object that holds very many keys, moved by somebody else", async () => {
    const meta = Object.fromEntries(Array.from({ length: 1100 }, (_, i) => [`k${i}`, i]))
    const { open } = await setup({
      tasks: [{ ...task("a"), meta }, task("b"), task("c")],
      settings: {},
    })
    const { doc, mirror } = await open()
    const other = await open()
    const [a, b] = mirror.state.tasks

    // what the other one writes in it makes it, here, an object of many keys that is not copied
    other.doc.emit([{ kind: "set", path: ["tasks", 0, "meta"], key: "k0", value: -1 }])
    await other.doc.whenSynced()
    await settle()
    expect(mirror.state.tasks[0]).toBe(a)

    other.doc.emit([
      { kind: "set", path: ["tasks", 0, "meta"], key: "k1", value: -2 },
      { kind: "move", path: ["tasks"], from: 0, to: "end" },
    ])
    await other.doc.whenSynced()
    await settle()
    expect(doc.getState().tasks.map((t) => t.id)).toEqual(["b", "c", "a"])
    expect(mirror.state.tasks[2]).toBe(a)
    expect(a.meta?.k1).toBe(-2)
    expect(mirror.state.tasks[0]).toBe(b)

    other.doc.emit([
      { kind: "set", path: ["tasks", 2], key: "title", value: "a, renamed" },
      { kind: "move", path: ["tasks"], from: 2, to: 0 },
    ])
    await other.doc.whenSynced()
    await settle()
    expect(mirror.state.tasks[0]).toBe(a)
    expect(a.title).toBe("a, renamed")
  })

  it("tells each reaction only about the keys and lists it read", async () => {
    const { open } = await setup({
      tasks: [task("a"), task("b")],
      settings: { theme: "dark" },
    })
    const { doc, mirror } = await open()
    const { state } = mirror
    const a = state.tasks[0]
    const runs = { title: 0, status: 0, keys: 0, has: 0, list: 0, ids: 0, replaced: 0 }
    const ids = computed(() => state.tasks.map((t) => t.id).join())
    const stops = [
      autorun(() => {
        a.title
        runs.title++
      }),
      autorun(() => {
        a.status
        runs.status++
      }),
      autorun(() => {
        Object.keys(state.settings)
        runs.keys++
      }),
      autorun(() => {
        "theme" in state.settings
        runs.has++
      }),
      autorun(() => {
        state.tasks.length
        runs.list++
      }),
      autorun(() => {
        ids.get()
        runs.ids++
      }),
      autorun(() => {
        state.tasks[1].title
        runs.replaced++
      }),
    ]
    const expectRuns = (expected: Partial<typeof runs>) => {
      expect(runs).toEqual({
        title: 1,
        status: 1,
        keys: 1,
        has: 1,
        list: 1,
        ids: 1,
        replaced: 1,
        ...expected,
      })
    }

    update(() => {
      draft(doc).tasks[0].status = "done"
    })
    // the list has another object in that position, but it stands for the same task
    expectRuns({ status: 2 })

    update(() => {
      draft(doc).settings.theme = "light"
    })
    // same keys, and the key is still there
    expectRuns({ status: 2 })

    update(() => {
      delete draft(doc).settings.theme
    })
    expectRuns({ status: 2, keys: 2, has: 2 })

    update(() => {
      draft(doc).tasks[1] = task("b") // equal, but another object
    })
    // the list changed, the ids it gives did not
    expectRuns({ status: 2, keys: 2, has: 2, list: 2, replaced: 2 })

    update(() => {
      draft(doc).tasks.push(task("c"))
    })
    expectRuns({ status: 2, keys: 2, has: 2, list: 3, ids: 2, replaced: 3 })

    update(() => {
      draft(doc).settings.theme = "dark" // the key is back
    })
    expectRuns({ status: 2, keys: 3, has: 3, list: 3, ids: 2, replaced: 3 })

    // nothing is kept for what nobody observes any more
    for (const stop of stops) stop()
    update(() => {
      draft(doc).tasks[0].title = "unobserved"
    })
    expect(a.title).toBe("unobserved")
    expectRuns({ status: 2, keys: 3, has: 3, list: 3, ids: 2, replaced: 3 })
  })
})
