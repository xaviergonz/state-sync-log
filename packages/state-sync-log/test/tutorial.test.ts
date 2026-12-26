import { loadDoc, recordStops, storedHead } from "./utils"
// Runs what docs/ says, page by page. If one of these fails, the tutorial is lying.
import "fake-indexeddb/auto"
import { IDBFactory } from "fake-indexeddb"
import { describe, expect, it, vi } from "vitest"
import { ephemeralState } from "../src/ephemeral"
import {
  applyOps,
  createOps,
  draft,
  editText,
  expectUnchanged,
  failValidation,
  isStateSyncLogError,
  keyedList,
  memoValidation,
  orderedMap,
  reconcile,
  type StateSyncLogChange,
  type StateSyncLogConnection,
  type StateSyncLogDoc,
  type StateSyncLogEphemeralMembership,
  StateSyncLogError,
  type StateSyncLogListPosition,
  type StateSyncLogPush,
  type StateSyncLogStop,
  StateSyncLogStore,
  type StateSyncLogTxRejected,
  type StateSyncLogValidate,
  setList,
  sortList,
  textGuard,
  update,
} from "../src/index"
import { StateSyncLogIndexedDbLocalPersistence } from "../src/indexeddb"
import {
  type StateSyncLogMessageChannel,
  StateSyncLogProtocolClient,
  StateSyncLogProtocolServer,
} from "../src/protocol"

// --- board.ts: the shared code of the tutorial ---------------------------------------------------

type Task = { id: string; title: string; status: "todo" | "doing" | "done" }
type Board = { tasks: Task[]; tags: string[]; settings: { theme: string } }

const emptyBoard: Board = { tasks: [], tags: [], settings: { theme: "light" } }

const wipLimit = memoValidation((board: Board) => {
  if (board.tasks.filter((task) => task.status === "doing").length > 3) {
    failValidation("at most 3 tasks in doing")
  }
})
const validTask = memoValidation((task: Task) => {
  if (task.title.trim() === "") failValidation("a task needs a title")
})
const validTheme = memoValidation((settings: Board["settings"]) => {
  if (!["light", "dark"].includes(settings.theme)) failValidation("unknown theme")
})

const validate = (board: Board) => {
  wipLimit(board)
  board.tasks.forEach(validTask)
  validTheme(board.settings)
}

const task = (id: string, status: Task["status"] = "todo"): Task => ({ id, title: id, status })

const channelOf = (port: MessagePort): StateSyncLogMessageChannel => ({
  send: (message) => port.postMessage(message),
  onMessage(listener) {
    const handler = (event: MessageEvent) => listener(event.data as Uint8Array)
    port.addEventListener("message", handler)
    port.start()
    return () => port.removeEventListener("message", handler)
  },
})

async function setup(initialState: Board = emptyBoard) {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Board>({ initialState })
  const open = (connection: StateSyncLogConnection = storeDoc.createConnection()) =>
    loadDoc<Board>({ connection, validate, autoCommit: false })
  return { store, storeDoc, open }
}

/** The "connection you can cut" of the connections page. */
function cuttable(inner: StateSyncLogConnection) {
  let online = true
  const listeners = new Set<(push: StateSyncLogPush) => void>()
  const joins = new Set<{ up(): void; down(): void }>()
  const call =
    <Args extends unknown[], Result>(fn: (...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      if (!online) throw new StateSyncLogError("unavailable")
      return fn(...args)
    }
  const connection: StateSyncLogConnection = {
    docId: inner.docId,
    sync: call(inner.sync),
    append: call(inner.append),
    commit: call(inner.commit),
    putBlobs: call(inner.putBlobs),
    touchBlobs: call(inner.touchBlobs),
    getBlobs: call(inner.getBlobs),
    joinEphemeral(sessionId, listener) {
      let membership: StateSyncLogEphemeralMembership | null = null
      const join = {
        // joined again, it is given the list
        up() {
          membership = inner.joinEphemeral(sessionId, listener)
        },
        // lost, not left: the others keep its values a while
        down() {
          membership?.leave(true)
          membership = null
          listener({ kind: "disconnected" })
        },
      }
      joins.add(join)
      if (online) join.up()
      return {
        show: (key, bytes) => membership?.show(key, bytes),
        leave(lost) {
          joins.delete(join)
          membership?.leave(lost)
          membership = null
        },
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      const unsubscribe = inner.subscribe((push) => {
        if (online) listener(push)
      })
      return () => {
        listeners.delete(listener)
        unsubscribe()
      }
    },
  }
  return {
    connection,
    setOnline(value: boolean) {
      online = value
      for (const listener of listeners) listener({ kind: value ? "behind" : "disconnected" })
      for (const join of joins) {
        if (value) {
          join.up()
        } else {
          join.down()
        }
      }
    },
  }
}

describe("docs/01 getting started", () => {
  it("syncs two clients in one process", async () => {
    const { open } = await setup()
    const alice = await open()
    const bob = await open()

    update(() => {
      draft(alice).tasks.push({ id: "t1", title: "Write the docs", status: "doing" })
    })
    expect(alice.getState().tasks.length).toBe(1)
    expect(bob.getState().tasks.length).toBe(0)

    await alice.whenSynced()
    await vi.waitFor(() => expect(bob.getState().tasks[0].title).toBe("Write the docs"))
  })
})

describe("docs/02 reading", () => {
  it("has an optimistic and a canonical state, both frozen and structurally shared", async () => {
    const { open } = await setup({ ...emptyBoard, tasks: [task("t1"), task("t2")] })
    const doc = await open()
    const before = doc.getState()

    update(() => {
      draft(doc).tasks[0].title = "renamed"
    })
    const after = doc.getState()
    expect(after).not.toBe(before)
    expect(after.tasks[0]).not.toBe(before.tasks[0])
    expect(after.tasks[1]).toBe(before.tasks[1])
    expect(after.settings).toBe(before.settings)

    expect(doc.getSyncedState().tasks[0].title).toBe("t1")
    expect(doc.getStatus().pendingTxs).toBe(1)
    await doc.whenSynced()
    expect(doc.getSyncedState().tasks[0].title).toBe("renamed")
    expect(doc.getStatus().pendingTxs).toBe(0)

    expect(() => {
      doc.getState().tasks[0].title = "x"
    }).toThrow(TypeError)
    expect(() => {
      ;(doc.getState().tasks as Task[]).push(task("t3"))
    }).toThrow(TypeError)
  })

  it("tells listeners what changed", async () => {
    const { open } = await setup({ ...emptyBoard, tasks: [task("t1")], tags: ["bug", "ui"] })
    const alice = await open()
    const bob = await open()
    const seen: { source: string; ops: unknown }[] = []
    const record = (_state: Board, change: StateSyncLogChange) =>
      seen.push({ source: change.source, ops: change.getAppliedOps() })
    alice.subscribe(record)
    const bobSeen: string[] = []
    bob.subscribe((_state, change) => bobSeen.push(change.source))

    update(() => {
      const board = draft(alice)
      board.tasks[0].status = "done"
      board.tags.push("urgent")
    })
    expect(seen).toEqual([
      {
        source: "local",
        ops: [
          { kind: "set", path: ["tasks", 0], key: "status", value: "done" },
          {
            kind: "splice",
            path: ["tags"],
            index: 2,
            deleteCount: 0,
            inserts: ["urgent"],
            removed: [],
          },
        ],
      },
    ])
    await alice.whenSynced()
    // the confirmation of my own tx changes nothing: no second call
    expect(seen.length).toBe(1)
    await vi.waitFor(() => expect(bobSeen).toEqual(["remote"]))
  })

  it("reports the status", async () => {
    const { storeDoc, open } = await setup()
    const link = cuttable(storeDoc.createConnection())
    const doc = await open(link.connection)
    const statuses: string[] = []
    doc.subscribeStatus((status) => statuses.push(`${status.connection} ${status.pendingTxs}`))
    await vi.waitFor(() => expect(doc.getStatus().connection).toBe("live"))

    link.setOnline(false)
    expect(doc.getStatus().connection).toBe("offline")
    update(() => {
      draft(doc).tags.push("offline edit")
    })
    expect(doc.getStatus().pendingTxs).toBe(1)
    expect(doc.getState().tags).toEqual(["offline edit"])

    link.setOnline(true)
    await doc.whenSynced()
    expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0, stopped: null })
    expect((await storedHead(storeDoc))?.lastIndex).toBe(1)
    expect(statuses).toContain("offline 1")
  })
})

describe("docs/03 editing", () => {
  it("update and emit each make one tx, and reconcile works on the whole state", async () => {
    const { open } = await setup({ ...emptyBoard, tasks: [task("t1"), task("t2")] })
    const doc = await open()
    let calls = 0
    doc.subscribe(() => calls++)

    const txId = update(() => {
      const board = draft(doc)
      board.tasks[0].status = "doing"
      board.tasks.push(task("t3"))
      board.settings.theme = "dark"
    })
    expect(txId!.id).toMatch(/^.+:\d+$/)
    expect(calls).toBe(1)

    expect(
      update(() => {
        draft(doc).settings.theme = "dark" // already
      })
    ).toBeNull()
    expect(calls).toBe(1)

    doc.emit([
      { kind: "set", path: ["tasks", 0], key: "status", value: "done" },
      { kind: "delete", path: ["settings"], key: "theme" },
      { kind: "set", path: ["settings"], key: "theme", value: "light" },
      { kind: "splice", path: ["tasks"], index: 1, deleteCount: 1, inserts: [] },
      { kind: "addToSet", path: ["tags"], value: "urgent" },
      { kind: "addToSet", path: ["tags"], value: "urgent" },
      { kind: "deleteFromSet", path: ["tags"], value: "old" },
      { kind: "expect", path: ["tasks", 0, "id"], value: "t1" },
      {
        kind: "text",
        path: ["tasks", 0],
        key: "title",
        edits: [{ at: 0, del: 0, insert: "Re: " }],
        guard: textGuard(doc.getState().tasks[0].title),
      },
    ])
    expect(doc.getState()).toEqual({
      tasks: [{ id: "t1", title: "Re: t1", status: "done" }, task("t3")],
      tags: ["urgent"],
      settings: { theme: "light" },
    })

    const target: Board = { ...doc.getState(), tags: ["urgent", "later"] }
    expect(update(() => void reconcile(draft(doc), target))).not.toBeNull()
    expect(doc.getState().tags).toEqual(["urgent", "later"])
    expect(doc.getState().tasks).toBe(target.tasks === doc.getState().tasks ? target.tasks : null)
    expect(update(() => void reconcile(draft(doc), doc.getState()))).toBeNull()
  })

  it("throws without changing or sending anything", async () => {
    const { storeDoc, open } = await setup({ ...emptyBoard, tasks: [task("t1")] })
    const doc = await open()
    const before = doc.getState()

    const codeAndMessage = (run: () => void) => {
      try {
        run()
      } catch (error) {
        if (isStateSyncLogError(error)) return `${error.code}: ${error.message}`
        throw error
      }
      return "nothing thrown"
    }

    expect(
      codeAndMessage(() =>
        update(() => {
          draft(doc).tasks[0].title = "  "
        })
      )
    ).toBe("validation: a task needs a title")
    expect(
      codeAndMessage(() =>
        doc.emit([{ kind: "set", path: ["tasks", 5], key: "title", value: "x" }])
      )
    ).toMatch(/^opError: /)
    expect(
      codeAndMessage(() =>
        doc.emit([{ kind: "expect", path: ["tasks", 0, "id"], value: "another" }])
      )
    ).toMatch(/^opError: /)
    expect(
      codeAndMessage(() =>
        doc.emit([{ kind: "set", path: ["settings"], key: "theme", value: undefined as never }])
      )
    ).toMatch(/^invalidValue: /)
    // all or nothing: the first op was fine
    expect(
      codeAndMessage(() =>
        doc.emit([
          { kind: "set", path: ["settings"], key: "theme", value: "dark" },
          { kind: "set", path: ["tasks", 0], key: "title", value: "" },
        ])
      )
    ).toBe("validation: a task needs a title")

    expect(doc.getState()).toBe(before)
    expect(doc.getStatus().pendingTxs).toBe(0)
    expect((await storedHead(storeDoc))?.lastIndex).toBe(0)
  })

  it("makes ops without a document", () => {
    const state: Board = { ...emptyBoard, tasks: [task("t1")] }
    const { nextState, ops } = createOps(state, (board) => {
      keyedList(board.tasks, "id").get("t1")!.status = "done"
    })
    expect(ops).toEqual([
      { kind: "set", path: ["tasks", { id: "t1" }], key: "status", value: "done" },
    ])
    expect(nextState.tasks[0].status).toBe("done")
    expect(applyOps(state, ops)).toEqual(nextState)
    expect(state.tasks[0].status).toBe("todo")
  })
})

describe("docs/03 editing: recipes, reconcile and expect", () => {
  type Poll = { votes: number; assignee: string | null; settings: { theme: string; lang: string } }
  const poll: Poll = { votes: 5, assignee: null, settings: { theme: "light", lang: "en" } }
  async function two() {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Poll>({ initialState: poll })
    const open = () =>
      loadDoc<Poll>({
        connection: storeDoc.createConnection(),
        autoCommit: false,
      })
    return { alice: await open(), bob: await open() }
  }
  const settle = async (...docs: StateSyncLogDoc<Poll>[]) => {
    for (const doc of docs) await doc.whenSynced()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const doc of docs) await doc.whenSynced()
  }

  it("copies what a recipe inserts, and records what is edited through the draft", async () => {
    const { open } = await setup()
    const doc = await open()
    const added: Task = { id: "t4", title: "Deploy", status: "todo" }
    update(() => {
      const board = draft(doc)
      board.tasks.push(added)
      board.tasks[board.tasks.length - 1].status = "doing"
      added.title = "ignored"
      board.tags = []
      setList(board.tags).add("urgent")
    })
    expect(doc.getState().tasks).toEqual([{ id: "t4", title: "Deploy", status: "doing" }])
    expect(doc.getState().tags).toEqual(["urgent"])
    await doc.whenSynced()
    expect(doc.getSyncedState()).toEqual(doc.getState())
  })

  it("undefined: deletes a property, and is refused in a list", async () => {
    type Loose = { tags: (string | undefined)[]; settings: { theme?: string } }
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Loose>({
      initialState: { tags: ["a"], settings: { theme: "light" } },
    })
    const doc = await loadDoc<Loose>({
      connection: storeDoc.createConnection(),
    })
    update(() => {
      draft(doc).settings.theme = undefined
    })
    expect(doc.getState().settings).toEqual({})
    expect("theme" in doc.getState().settings).toBe(false)
    expect(() =>
      update(() => {
        draft(doc).tags[0] = undefined
      })
    ).toThrow(expect.objectContaining({ code: "invalidValue" }))
    expect(() =>
      update(() => {
        draft(doc).tags.push(undefined)
      })
    ).toThrow(expect.objectContaining({ code: "invalidValue" }))
    expect(doc.getState().tags).toEqual(["a"])
  })

  it("the length of a list: shorter only, and a key named __proto__ is refused", async () => {
    type Loose = { tags: string[]; byName: Record<string, number> }
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Loose>({
      initialState: { tags: ["a", "b"], byName: {} },
    })
    const doc = await loadDoc<Loose>({
      connection: storeDoc.createConnection(),
    })
    expect(() =>
      update(() => {
        draft(doc).tags.length = 5
      })
    ).toThrow("Cannot create sparse array")
    expect(doc.getState().tags).toEqual(["a", "b"])
    update(() => {
      draft(doc).tags.length = 0
    })
    expect(doc.getState().tags).toEqual([])
    await doc.whenSynced()
    expect(doc.getSyncedState().tags).toEqual([])

    const name: string = "__proto__"
    expect(() =>
      update(() => {
        draft(doc).byName[name] = 1
      })
    ).toThrow(expect.objectContaining({ code: "invalidValue" }))
    expect(doc.getState().byName).toEqual({})
  })

  it("throws what the recipe throws, and nothing changes", async () => {
    const { open } = await setup()
    const doc = await open()
    const before = doc.getState()
    expect(() =>
      update(() => {
        draft(doc).tags.push("a")
        throw new RangeError("mine")
      })
    ).toThrow(RangeError)
    expect(doc.getState()).toBe(before)
    expect(doc.getStatus().pendingTxs).toBe(0)
  })

  it("reconcile keeps what others changed in the same object; assigning does not", async () => {
    for (const [save, lang] of [
      [(draft: Poll, form: Poll["settings"]) => void reconcile(draft.settings, form), "es"],
      [(draft: Poll, form: Poll["settings"]) => void (draft.settings = form), "en"],
    ] as const) {
      const { alice, bob } = await two()
      const form = { ...alice.getState().settings, theme: "dark" }
      // at the same time: neither has seen the other's edit
      update(() => {
        draft(bob).settings.lang = "es"
      })
      update(() => save(draft(alice), form))
      await settle(alice, bob)
      expect(bob.getState().settings).toEqual({ theme: "dark", lang })
      expect(alice.getState()).toEqual(bob.getState())
    }
    const { alice } = await two()
    const target = { ...alice.getState(), votes: 9 }
    update(() => void reconcile(draft(alice), target))
    expect(alice.getState()).toEqual(target)
  })

  it("expectUnchanged rejects the vote computed from a count that changed", async () => {
    const { alice, bob } = await two()
    const vote = (doc: StateSyncLogDoc<Poll>) =>
      update(() => {
        const root = draft(doc)
        expectUnchanged(() => root.votes)
        root.votes += 1
      })
    const first = vote(alice)
    const second = vote(bob)
    await settle(alice, bob)
    const outcomes = [await first!.whenDecided(), await second!.whenDecided()]
    expect(outcomes.filter((outcome) => outcome.kind === "accepted")).toHaveLength(1)
    const rejected = outcomes.find((outcome) => outcome.kind === "rejected")
    expect(rejected).toMatchObject({ kind: "rejected", reason: "opError" })
    expect(alice.getState().votes).toBe(6)
    // the one that lost votes again, on the new count
    vote(outcomes[0].kind === "rejected" ? alice : bob)
    await settle(alice, bob)
    expect(alice.getState().votes).toBe(7)
    expect(bob.getState().votes).toBe(7)

    // taking what nobody has
    update(() => {
      const root = draft(alice)
      expectUnchanged(() => root.assignee)
      root.assignee = "alice"
    })
    const late = update(() => {
      const root = draft(bob)
      expectUnchanged(() => root.assignee)
      root.assignee = "bob"
    })
    await settle(alice, bob)
    expect((await late!.whenDecided()).kind).toBe("rejected")
    expect(bob.getState().assignee).toBe("alice")
  })
})

describe("docs/03 editing: editing a text", () => {
  it("sends what changed, applied only to the text it was made on", async () => {
    const { open } = await setup({ ...emptyBoard, tasks: [task("t1"), task("t2")] })
    const alice = await open()
    const bob = await open()

    const { ops } = createOps(alice.getState(), (board) => {
      editText(() => keyedList(board.tasks, "id").get("t2")!.title).set("t2, again")
    })
    expect(ops).toEqual([
      {
        kind: "text",
        path: ["tasks", { id: "t2" }],
        key: "title",
        edits: [{ at: 2, del: 0, insert: ", again" }],
        guard: textGuard("t2"),
      },
    ])

    const tx = update(() => {
      const title = editText(() => draft(alice).tasks[0].title)
      title.splice(0, 0, "[urgent] ")
      title.splice(title.get().length, 0, "!")
    })
    expect(alice.getState().tasks[0].title).toBe("[urgent] t1!")
    expect(await tx!.whenDecided()).toEqual({ kind: "accepted" })
    await vi.waitFor(() => expect(bob.getState().tasks[0].title).toBe("[urgent] t1!"))

    // two people typing in one field: the edit the log orders second is rejected
    const first = update(() => {
      editText(() => draft(alice).tasks[0].title).set("[urgent] t1, today!")
    })
    const second = update(() => {
      editText(() => draft(bob).tasks[0].title).set("[later] t1!")
    })
    const outcomes = [await first!.whenDecided(), await second!.whenDecided()]
    expect(outcomes.filter((outcome) => outcome.kind === "accepted")).toHaveLength(1)
    expect(outcomes.find((outcome) => outcome.kind === "rejected")).toMatchObject({
      reason: "opError",
    })
    const kept = outcomes[0].kind === "accepted" ? "[urgent] t1, today!" : "[later] t1!"
    await vi.waitFor(() => expect(alice.getState().tasks[0].title).toBe(kept))
    await vi.waitFor(() => expect(bob.getState().tasks[0].title).toBe(kept))

    // an edit past the end is a bug of the caller
    expect(() =>
      update(() => {
        editText(() => draft(alice).tasks[0].title).splice(100, 1)
      })
    ).toThrow(Error)
  })
})

describe("docs/03 editing: sorting a list", () => {
  it("sorts by keys, and by the item itself", async () => {
    const { open } = await setup({
      tasks: [
        { id: "t1", title: "b", status: "todo" },
        { id: "t2", title: "C", status: "doing" },
        { id: "t3", title: "a", status: "todo" },
      ],
      tags: ["urgent", "bug", "Later"],
      settings: { theme: "light" },
    })
    const doc = await open()
    update(() => {
      const board = draft(doc)
      sortList(
        board.tasks,
        { by: (task) => task.status },
        { by: (task) => task.title, order: "desc", caseInsensitive: true }
      )
      sortList(board.tags)
    })
    expect(doc.getState().tasks.map((t) => t.id)).toEqual(["t2", "t1", "t3"])
    expect(doc.getState().tags).toEqual(["Later", "bug", "urgent"])
    await doc.whenSynced()
    expect(doc.getSyncedState()).toEqual(doc.getState())
  })

  it("keeps a rename the log orders first, where sort(compare) writes over it", () => {
    const base: Board = {
      tasks: [task("b"), task("a"), task("c")],
      tags: [],
      settings: { theme: "light" },
    }
    const rename = createOps(base, (board) => {
      keyedList(board.tasks, "id").get("a")!.title = "z"
    }).ops
    const withCompare = createOps(base, (board) => {
      board.tasks.sort((x, y) => (x.title < y.title ? -1 : x.title > y.title ? 1 : 0))
    }).ops
    const withSortList = createOps(base, (board) => {
      sortList(board.tasks, { by: (task) => task.title })
    }).ops
    const renamed = applyOps(base, rename)
    expect(applyOps(renamed, withCompare).tasks.map((t) => t.title)).toEqual(["a", "b", "c"])
    expect(applyOps(renamed, withSortList).tasks.map((t) => t.title)).toEqual(["b", "c", "z"])
  })

  it("records a reverse, and two at the same time cancel each other", () => {
    const base: Board = { tasks: [task("a"), task("b")], tags: [], settings: { theme: "light" } }
    const reverse = createOps(base, (board) => {
      board.tasks.reverse()
    }).ops
    expect(reverse).toEqual([{ kind: "reverse", path: ["tasks"] }])
    expect(applyOps(applyOps(base, reverse), reverse)).toEqual(base)
  })
})

describe("docs/03 editing: an object by id, with and without an order", () => {
  type Item = { title: string }
  type Shop = { items: Record<string, Item>; order: string[] }
  const sameIds = (shop: Shop) => {
    if (shop.order.length !== Object.keys(shop.items).length) failValidation()
    if (!shop.order.every((id) => id in shop.items)) failValidation()
  }
  async function two(initialState: Shop) {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Shop>({ initialState })
    const open = () =>
      loadDoc<Shop>({
        connection: storeDoc.createConnection(),
        validate: sameIds,
        autoCommit: false,
      })
    return { alice: await open(), bob: await open() }
  }
  const settle = async (...docs: StateSyncLogDoc<Shop>[]) => {
    for (let round = 0; round < 2; round++) {
      for (const doc of docs) await doc.whenSynced()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  const shop = (...ids: string[]): Shop => ({
    items: Object.fromEntries(ids.map((id) => [id, { title: id.toUpperCase() }])),
    order: ids,
  })

  it("an object by id: adds do not collide, and a deleted item rejects its edits", async () => {
    const { alice, bob } = await two(shop("a"))
    update(() => {
      const root = draft(alice)
      const items = orderedMap(root.items, root.order)
      items.add("x", { title: "X" })
    })
    update(() => {
      const root = draft(bob)
      orderedMap(root.items, root.order).add("y", { title: "Y" })
    })
    await settle(alice, bob)
    expect(alice.getState().order).toEqual(["a", "x", "y"])
    expect(bob.getState()).toEqual(alice.getState())

    // edits are plain paths, and they only touch their item
    const before = alice.getState().items.a
    update(() => {
      draft(alice).items.x.title = "renamed"
    })
    expect(alice.getState().items.a).toBe(before)
    await settle(alice, bob)

    // Bob deletes what Alice edits
    update(() => {
      const root = draft(bob)
      orderedMap(root.items, root.order).remove("x")
    })
    const txId = update(() => {
      draft(alice).items.x.title = "again"
    })
    await settle(alice, bob)
    expect(await txId!.whenDecided()).toMatchObject({ kind: "rejected", reason: "opError" })
    expect(alice.getState()).toEqual({
      items: { a: { title: "A" }, y: { title: "Y" } },
      order: ["a", "y"],
    })

    // both delete the same one
    const first = update(() => {
      const root = draft(alice)
      orderedMap(root.items, root.order).remove("y")
    })
    const second = update(() => {
      const root = draft(bob)
      orderedMap(root.items, root.order).remove("y")
    })
    await settle(alice, bob)
    expect((await first!.whenDecided()).kind).toBe("accepted")
    expect((await second!.whenDecided()).kind).toBe("accepted")
    expect(bob.getState()).toEqual(shop("a"))
  })

  it("the order: moves by id land where they said, whatever others did meanwhile", async () => {
    const { alice, bob } = await two(shop("a", "b", "c", "d", "e"))
    const move = (doc: StateSyncLogDoc<Shop>, id: string, to: StateSyncLogListPosition<string>) =>
      update(() => {
        const root = draft(doc)
        orderedMap(root.items, root.order).move(id, to)
      })

    // two different items, at the same time
    move(alice, "e", { after: "a" })
    move(bob, "b", { after: "d" })
    await settle(alice, bob)
    expect(alice.getState().order).toEqual(["a", "e", "c", "d", "b"])
    expect(bob.getState().order).toEqual(["a", "e", "c", "d", "b"])

    // the same item: the last one in the log wins
    move(alice, "c", "start")
    move(bob, "c", "end")
    await settle(alice, bob)
    expect(alice.getState().order).toEqual(["a", "e", "d", "b", "c"])

    // Alice reorders a lot while Bob, who has seen none of it, moves one item after another
    update(() => {
      const root = draft(alice)
      const items = orderedMap(root.items, root.order)
      items.move("a", "end")
      items.move("b", "start")
      items.add("f", { title: "F" }, { before: "d" })
    })
    move(bob, "e", { after: "d" })
    await settle(alice, bob)
    expect(alice.getState().order).toEqual(["b", "f", "d", "e", "c", "a"])
    expect(bob.getState()).toEqual(alice.getState())

    // the item moved, or the one it is put next to, is deleted meanwhile: rejected and undone
    update(() => {
      const root = draft(alice)
      orderedMap(root.items, root.order).remove("d")
    })
    const moved = move(bob, "d", "start")
    await settle(alice, bob)
    expect(await moved!.whenDecided()).toMatchObject({ kind: "rejected", reason: "opError" })
    update(() => {
      const root = draft(alice)
      orderedMap(root.items, root.order).remove("f")
    })
    const anchored = move(bob, "a", { after: "f" })
    await settle(alice, bob)
    expect(await anchored!.whenDecided()).toMatchObject({ kind: "rejected", reason: "opError" })
    expect(bob.getState().order).toEqual(["b", "e", "c", "a"])
    expect(bob.getState()).toEqual(alice.getState())
  })

  it("records operations that name the ids", () => {
    const { ops } = createOps(shop("a", "b"), (draft) => {
      const items = orderedMap(draft.items, draft.order)
      items.add("c", { title: "C" }, { after: "a" })
      items.move("b", { before: "a" })
      items.remove("a")
      expect(items.values().map((item) => item.title)).toEqual(["B", "C"])
    })
    expect(ops).toEqual([
      { kind: "set", path: ["items"], key: "c", value: { title: "C" } },
      {
        kind: "splice",
        path: ["order"],
        index: { after: { "": "a" } },
        deleteCount: 0,
        inserts: ["c"],
      },
      { kind: "move", path: ["order"], from: { "": "b" }, to: { "": "a" } },
      { kind: "delete", path: ["items"], key: "a" },
      { kind: "deleteFromSet", path: ["order"], value: "a" },
    ])
  })
})

describe("docs/04 validation", () => {
  it("rejects for everybody the edit that arrives second", async () => {
    const { open } = await setup({
      ...emptyBoard,
      tasks: [task("t1", "doing"), task("t2", "doing"), task("t3"), task("t4")],
    })
    const aliceRejected: StateSyncLogTxRejected[] = []
    const bobRejected: StateSyncLogTxRejected[] = []
    const alice = await open()
    const bob = await open()
    alice.subscribeTxRejected((event) => aliceRejected.push(event))
    bob.subscribeTxRejected((event) => bobRejected.push(event))

    // both see 2 in "doing", so both are let through locally
    const aliceTx = update(() => {
      keyedList(draft(alice).tasks, "id").get("t3")!.status = "doing"
    })
    const bobTx = update(() => {
      const board = draft(bob)
      keyedList(board.tasks, "id").get("t4")!.status = "doing"
      board.tags.push("mine")
    })
    expect(bob.getState().tasks[3].status).toBe("doing")

    const outcome = await bobTx!.whenDecided()
    await Promise.all([alice.whenSynced(), bob.whenSynced()])
    await vi.waitFor(() => expect(alice.getState()).toEqual(bob.getState()))

    // Alice's reached the server first: hers stands, his is undone whole (the tag too)
    expect(aliceTx).not.toBeNull()
    expect(outcome).toEqual({
      kind: "rejected",
      reason: "validation",
      message: "at most 3 tasks in doing",
    })
    expect(bob.getState().tasks.map((t) => t.status)).toEqual(["doing", "doing", "doing", "todo"])
    expect(bob.getState().tags).toEqual([])
    // every client decides it; its author is the one who is told
    expect(bobRejected).toEqual([
      expect.objectContaining({
        txId: bobTx!.id,
        reason: "validation",
        message: "at most 3 tasks in doing",
      }),
    ])
    expect(aliceRejected).toEqual([])
  })

  it("names the rule that rejected, and stops on a validator that throws", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({ initialState: emptyBoard })
    const stops: StateSyncLogStop[] = []
    const strict: StateSyncLogValidate<Board> = (board, { previous }) => {
      if (board.tags === previous.tags) return
      if (board.tags.length > 2) failValidation("at most 2 tags")
      if (board.tags.includes("boom")) throw new Error("a bug in the rules")
    }
    const doc = await loadDoc<Board>({
      connection: storeDoc.createConnection(),
      validate: strict,
      whileLoading: (doc) => recordStops(doc, stops),
    })

    update(() => {
      draft(doc).tags.push("a", "b")
    })
    expect(() =>
      update(() => {
        draft(doc).tags.push("c")
      })
    ).toThrow(expect.objectContaining({ code: "validation", message: "at most 2 tags" }))

    let thrown: unknown
    try {
      update(() => {
        draft(doc).tags[0] = "boom"
      })
    } catch (error) {
      thrown = error
    }
    // in my own edit, a bug in the rules is thrown at me as it is; nothing stops
    expect(thrown).toEqual(new Error("a bug in the rules"))
    expect(doc.getStatus().stopped).toBeNull()

    // in somebody else's, I cannot decide: the document stops
    const other = await loadDoc<Board>({
      connection: storeDoc.createConnection(),
    })
    update(() => {
      draft(other).tags[0] = "boom"
    })
    await vi.waitFor(() => expect(doc.getStatus().stopped?.reason).toBe("validatorFault"))
    expect(stops).toEqual([{ reason: "validatorFault", error: new Error("a bug in the rules") }])
    expect(() => doc.getState()).not.toThrow()
    expect(() => doc.emit([])).toThrow(expect.objectContaining({ code: "stopped" }))
  })
})

describe("docs/05 life of an edit", () => {
  it("whenDecided tells what the log did with one edit", async () => {
    const { open } = await setup({ ...emptyBoard, tasks: [task("t1")] })
    const alice = await open()
    const bob = await open()

    const accepted = update(() => {
      draft(alice).tags.push("x")
    })
    expect(await accepted!.whenDecided()).toEqual({ kind: "accepted" })
    // also when asked late
    expect(await accepted!.whenDecided()).toEqual({ kind: "accepted" })

    // Bob deletes the task while Alice renames it by key
    update(() => {
      keyedList(draft(bob).tasks, "id").remove("t1")
    })
    const lost = update(() => {
      keyedList(draft(alice).tasks, "id").get("t1")!.title = "renamed"
    })
    expect(alice.getState().tasks[0].title).toBe("renamed")
    const outcome = await lost!.whenDecided()
    expect(outcome).toMatchObject({ kind: "rejected", reason: "opError" })
    expect(alice.getState().tasks).toEqual([])
  })
})

describe("docs/06 offline, persistence and commits", () => {
  it("opens without the network and sends what was pending", async () => {
    const { storeDoc } = await setup()
    const indexedDB = new IDBFactory()
    const link = cuttable(storeDoc.createConnection())
    const load = () =>
      loadDoc<Board>({
        connection: link.connection,
        validate,
        persistence: new StateSyncLogIndexedDbLocalPersistence({ indexedDB }),
      })

    const first = await load()
    update(() => {
      draft(first).tags.push("online")
    })
    await first.whenSynced()
    link.setOnline(false)
    update(() => {
      draft(first).tags.push("offline")
    })
    await first.whenPersisted()
    first.dispose()

    // a reload, still offline
    const second = await load()
    expect(second.getState().tags).toEqual(["online", "offline"])
    expect(second.getStatus().pendingTxs).toBe(1)
    await vi.waitFor(() => expect(second.getStatus().connection).toBe("offline"))

    link.setOnline(true)
    await second.whenSynced()
    const other = await loadDoc<Board>({
      connection: storeDoc.createConnection(),
      validate,
    })
    expect(other.getState().tags).toEqual(["online", "offline"])
    second.dispose()
  })

  it("fails to open offline with no local copy", async () => {
    const { storeDoc, open } = await setup()
    const link = cuttable(storeDoc.createConnection())
    link.setOnline(false)
    await expect(open(link.connection)).rejects.toMatchObject({ code: "unavailable" })
  })

  it("commits fold the log into the head", async () => {
    const { storeDoc, open } = await setup()
    const doc = await open() // autoCommit: false
    update(() => {
      draft(doc).tags.push("a")
    })
    update(() => {
      draft(doc).tags.push("b")
    })
    await doc.whenSynced()
    expect(doc.getStatus().uncommittedEntries).toBe(2)
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: emptyBoard,
      uncommittedEntries: 2,
      lastIndex: 2,
    })

    await doc.commit()
    expect(doc.getStatus().uncommittedEntries).toBe(0)
    expect(await storeDoc.readCommittedState()).toMatchObject({
      state: { ...emptyBoard, tags: ["a", "b"] },
      uncommittedEntries: 0,
      lastIndex: 2,
    })
  })
})

describe("docs/07 the server", () => {
  it("creates, finds, exports and deletes documents", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({ docId: "board-1", initialState: emptyBoard })
    expect(storeDoc.docId).toBe("board-1")
    await expect(
      store.createDoc<Board>({ docId: "board-1", initialState: emptyBoard })
    ).rejects.toMatchObject({ code: "alreadyExists" })

    expect(await store.doc("board-1").exists()).toBe(true)
    const missing = store.doc("nope") // never throws
    expect(await missing.exists()).toBe(false)
    await expect(missing.readCommittedState()).rejects.toMatchObject({ code: "notFound" })
    await expect(loadDoc<Board>({ connection: missing.createConnection() })).rejects.toMatchObject({
      code: "notFound",
    })

    const doc = await loadDoc<Board>({
      connection: storeDoc.createConnection(),
      validate,
    })
    await storeDoc.delete()
    await vi.waitFor(() => expect(doc.getStatus().stopped?.reason).toBe("documentDeleted"))
    expect(() => doc.emit([])).toThrow(expect.objectContaining({ code: "stopped" }))
    expect(await storeDoc.exists()).toBe(false)
  })

  it("gives each connection its permissions", async () => {
    const { storeDoc, open } = await setup()
    const reader = await open(storeDoc.createConnection({ readOnly: true }))
    expect(reader.getStatus().readOnly).toBe(true)
    expect(() =>
      update(() => {
        draft(reader).tags.push("x")
      })
    ).toThrow(expect.objectContaining({ code: "readOnly" }))

    await expect(reader.commit()).rejects.toMatchObject({ code: "unauthorized" })

    const writer = await open(storeDoc.createConnection())
    update(() => {
      draft(writer).tags.push("x")
    })
    await writer.commit()
    await vi.waitFor(() => expect(reader.getState().tags).toEqual(["x"]))
  })

  it("asks access again when the rights of a user change", async () => {
    const { store, storeDoc, open } = await setup()
    const { docId } = storeDoc
    const roles = new Map([["ana", "editor"]])
    const serversOf = new Map<string, Set<StateSyncLogProtocolServer>>()

    const { port1, port2 } = new MessageChannel()
    const server = new StateSyncLogProtocolServer({
      channel: channelOf(port1),
      store,
      access: async () => {
        const role = roles.get("ana")
        if (role === undefined) throw new StateSyncLogError("unauthorized")
        return { readOnly: role !== "editor" }
      },
    })
    serversOf.set("ana", new Set([server]))
    const changeRole = (userId: string, role: string | undefined) => {
      if (role === undefined) roles.delete(userId)
      else roles.set(userId, role)
      for (const server of serversOf.get(userId) ?? []) server.recheckAccess(docId)
    }

    const link = new StateSyncLogProtocolClient({ channel: channelOf(port2) })
    const doc = await open(link.createConnection(docId))
    expect(doc.getStatus().readOnly).toBe(false)
    changeRole("ana", "reader")
    await vi.waitFor(() => expect(doc.getStatus().readOnly).toBe(true))
    changeRole("ana", "editor")
    await vi.waitFor(() => expect(doc.getStatus().readOnly).toBe(false))
    changeRole("ana", undefined)
    await vi.waitFor(() => expect(doc.getStatus().stopped).not.toBeNull())

    doc.dispose()
    server.dispose()
    port1.close()
    port2.close()
  })
})

describe("docs/11 your own transport", () => {
  it("carries documents over any channel of binary messages", async () => {
    const store = new StateSyncLogStore()
    await store.createDoc<Board>({ docId: "board-1", initialState: emptyBoard })
    await store.createDoc<Board>({ docId: "secret", initialState: emptyBoard })

    // two ends joined in memory; a MessagePort pair or a WebRTC data channel look the same
    const { port1, port2 } = new MessageChannel()
    const channelServer = new StateSyncLogProtocolServer({
      channel: channelOf(port1),
      store,
      access: (docId) => {
        if (docId === "secret") throw new StateSyncLogError("unauthorized")
        return {}
      },
    })
    const link = new StateSyncLogProtocolClient({ channel: channelOf(port2) })

    const remote = await loadDoc<Board>({
      connection: link.createConnection("board-1"),
      validate,
    })
    const local = await loadDoc<Board>({
      connection: store.doc("board-1").createConnection(),
      validate,
    })
    update(() => {
      draft(remote).tags.push("over the port")
    })
    await remote.whenSynced()
    await vi.waitFor(() => expect(local.getState().tags).toEqual(["over the port"]))

    await expect(
      loadDoc<Board>({
        connection: link.createConnection("secret"),
      })
    ).rejects.toMatchObject({ code: "unauthorized" })
    await expect(
      loadDoc<Board>({
        connection: link.createConnection("missing"),
      })
    ).rejects.toMatchObject({ code: "notFound" })

    link.notifyClose()
    expect(remote.getStatus().connection).toBe("offline")
    link.notifyOpen()
    await vi.waitFor(() => expect(remote.getStatus().connection).toBe("live"))

    remote.dispose()
    local.dispose()
    channelServer.dispose()
    port1.close()
    port2.close()
  })
  it("cuts the ephemeral state too, with a connection that can be cut", async () => {
    const { storeDoc, open } = await setup()
    const link = cuttable(storeDoc.createConnection())
    const alice = await open(link.connection)
    const bob = await open()
    const bobUsers = ephemeralState<string>(bob, "users")
    bobUsers.subscribe(() => {})
    ephemeralState<string>(alice, "users").setLocal("Alice")
    await vi.waitFor(() => expect(bobUsers.getState().peers).toHaveLength(1))

    link.setOnline(false)
    ephemeralState<string>(alice, "users").setLocal("Alice, offline")
    link.setOnline(true)
    // its own value is sent again with the list it is given
    await vi.waitFor(() =>
      expect(bobUsers.getState().peers.map(({ value }) => value)).toEqual(["Alice, offline"])
    )
  })
})

describe("docs/09 versions", () => {
  it("stops old code when new code opens the document", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({ initialState: emptyBoard })
    const upgrades: (number | null)[] = []
    const old = await loadDoc<Board>({
      connection: storeDoc.createConnection(),
      validate,
      whileLoading: (doc) =>
        doc.subscribeStatus(({ stopped }) => {
          if (stopped?.reason === "versionRequired") {
            upgrades.push(stopped.requiredVersion)
          }
        }),
    })
    update(() => {
      draft(old).tags.push("one", "two", "three")
    })
    await old.whenSynced()

    const validateV2: StateSyncLogValidate<Board> = (board) => {
      validate(board)
      if (board.tags.length > 3) failValidation("at most 3 tags")
    }
    const fresh = await loadDoc<Board>({
      connection: storeDoc.createConnection(),
      version: 2,
      validate: validateV2,
    })
    await vi.waitFor(() => expect(old.getStatus().stopped?.reason).toBe("versionRequired"))
    expect(upgrades).toEqual([2])
    expect(() => old.emit([])).toThrow(expect.objectContaining({ code: "stopped" }))
    expect(() =>
      update(() => {
        draft(fresh).tags.push("four")
      })
    ).toThrow(expect.objectContaining({ code: "validation" }))
  })

  it("migrates the state, commits it migrated, and tells the server its version", async () => {
    type Label = { name: string; color: string }
    type BoardV4 = { tasks: Task[]; labels: Label[]; settings: { theme: string } }
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({ initialState: emptyBoard })
    const old = await loadDoc<Board>({
      connection: storeDoc.createConnection(),
      validate,
    })
    update(() => {
      draft(old).tags.push("urgent")
    })
    await old.whenSynced()

    const doc = await loadDoc<BoardV4>({
      connection: storeDoc.createConnection(),
      // version 2 only changed the rules
      version: 4,
      migrations: {
        3: (board) => {
          board.labels = board.tags
          delete board.tags
        },
        4: (board) => {
          board.labels = board.labels.map((name: string) => ({ name, color: "grey" }))
        },
      },
    })
    expect(doc.getState().labels).toEqual([{ name: "urgent", color: "grey" }])
    await vi.waitFor(async () =>
      expect(await storeDoc.readCommittedState()).toMatchObject({
        version: 4,
        state: { labels: [{ name: "urgent", color: "grey" }] },
      })
    )
    expect(old.getStatus().stopped?.reason).toBe("versionRequired")
  })
})

describe("docs/05 what a listener sees", () => {
  it("one call per local edit and per batch, none for a plain confirmation", async () => {
    const setupResult = await setup({ ...emptyBoard, tasks: [task("t1")] })
    const { storeDoc, open } = setupResult
    const link = cuttable(storeDoc.createConnection())
    const alice = await open(link.connection)
    const bob = await open()
    const seen: string[] = []
    alice.subscribe((state, change) =>
      seen.push(`${change.source}${change.rebased ? " rebased" : ""}: ${state.tags.join(",")}`)
    )

    // Bob's edit reaches the log while Alice's is pending
    link.setOnline(false)
    update(() => {
      draft(alice).tags.push("alice")
    })
    update(() => {
      draft(bob).tags.push("bob")
    })
    await bob.whenSynced()
    link.setOnline(true)
    await alice.whenSynced()
    // a push goes to the end of the list as it is when the log orders it
    expect(seen).toEqual(["local: alice", "remote rebased: bob,alice"])
  })
})

describe("docs/14 applyTx", () => {
  it("lets a mirror decide", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({
      initialState: { ...emptyBoard, tasks: [task("t1")] },
    })
    const tasksById = new Map<string, Task>()
    const fill = (board: Board) => {
      tasksById.clear()
      for (const item of board.tasks) tasksById.set(item.id, item)
    }
    const doc = await loadDoc<Board>({
      connection: storeDoc.createConnection(),
      applyTx: {
        reset: fill,
        apply(_ops, { candidate }) {
          if (new Set(candidate.tasks.map((item) => item.id)).size !== candidate.tasks.length) {
            failValidation()
          }
          fill(candidate)
        },
        revert(_inverseOps, { previous }) {
          fill(previous)
        },
      },
    })
    expect([...tasksById.keys()]).toEqual(["t1"])
    update(() => {
      draft(doc).tasks.push(task("t2"))
    })
    expect([...tasksById.keys()]).toEqual(["t1", "t2"])
    expect(() =>
      update(() => {
        draft(doc).tasks.push(task("t2"))
      })
    ).toThrow(expect.objectContaining({ code: "validation" }))
    expect([...tasksById.keys()]).toEqual(["t1", "t2"])
    await doc.whenSynced()
  })
})
