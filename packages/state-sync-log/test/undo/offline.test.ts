import { expect, it, onTestFinished } from "vitest"
import {
  draft,
  failValidation,
  keyedList,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { createUndoManager, type StateSyncLogUndoFailure } from "../../src/undo"
import { flakyConnection, settle } from "../utils"
import { type Client, converged, ids, initialTasks, type Tasks, twoClients } from "./helpers"

/** The seqs of each append of this client, in order. */
const appendsOf = (client: Client<Tasks>) => client.appends.map(({ seqs }) => seqs)

it("an edit undone offline goes out with its undo after it, and every client ends where it started", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()

  update(() => {
    draft(ana.doc).title = "T1"
  })
  expect(undo.undo().kind).toBe("applied")
  expect(ana.doc.getState().title).toBe("B")
  expect(ana.doc.getStatus().pendingTxs).toBe(2)

  ana.line.setOnline(true)
  await settle()
  // the original first, then its undo, once the original was decided
  expect(appendsOf(ana)).toEqual([[1], [2]])
  expect(luis.doc.getState().title).toBe("B")
  expect(ana.doc.getState().title).toBe("B")
  const end = await converged(ana.doc, luis.doc)
  expect(end.same).toBe(true)
  expect(end.pending).toEqual([0, 0])
  expect(ana.rejected).toEqual([])
  expect(ana.discarded).toEqual([])
  // the step can be redone
  expect(undo.redoStack.length).toBe(1)
  expect(undo.redo().kind).toBe("applied")
  await settle()
  expect(luis.doc.getState().title).toBe("T1")
})

it("an edit undone offline while another client changed the same value ends with that client's value", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()

  // Ana, offline: "B" -> "B2", and undoes it (she sees "B")
  update(() => {
    draft(ana.doc).title = "B2"
  })
  undo.undo()
  expect(ana.doc.getState().title).toBe("B")
  // Luis, meanwhile
  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()

  ana.line.setOnline(true)
  await settle()
  expect(luis.doc.getState().title).toBe("Luis")
  expect(ana.doc.getState().title).toBe("Luis")
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(ana.rejected).toEqual([])
})

it("the edit on the wire when the line dropped is undone only after the log decided it", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  // the append gets to the store, its answer is lost
  ana.line.loseNextAppendAnswer()
  update(() => {
    draft(ana.doc).title = "T1"
  })
  await settle()
  ana.line.setOnline(false)
  await settle()
  expect(undo.undo().kind).toBe("applied")
  expect(ana.doc.getState().title).toBe("B")
  expect(appendsOf(ana)).toEqual([[1]])

  ana.line.setOnline(true)
  await settle()
  // the undo waited for the original to be read from the log, and went alone
  expect(appendsOf(ana).slice(-1)).toEqual([[2]])
  expect(
    appendsOf(ana)
      .flat()
      .filter((seq) => seq === 2)
  ).toHaveLength(1)
  expect(luis.doc.getState().title).toBe("B")
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(ana.rejected).toEqual([])
})

it("undoing an offline step with unrecorded edits after it keeps their order and numbers", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()

  update(() => {
    draft(ana.doc).title = "T1"
  })
  undo.withoutUndo(() => {
    update(() => {
      draft(ana.doc).count = 5
    })
  })
  // another emitter, which the manager does not record either
  undo.withoutUndo(() => {
    ana.doc.emit([{ kind: "set", path: ["meta"], key: "k", value: 1 }])
  })
  expect(undo.undo().kind).toBe("applied")

  ana.line.setOnline(true)
  await settle()
  expect(appendsOf(ana)).toEqual([[1, 2, 3], [4]])
  expect(luis.doc.getState()).toMatchObject({ title: "B", count: 5, meta: { k: 1 } })
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(ana.discarded).toEqual([])
  expect(ana.rejected).toEqual([])
})

it("undo then redo before the original is decided goes out one link per round trip and keeps the edit", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  update(() => {
    draft(ana.doc).title = "T1"
  })
  undo.undo()
  undo.redo()
  expect(ana.doc.getState().title).toBe("T1")
  ana.line.setOnline(true)
  await settle()
  expect(appendsOf(ana)).toEqual([[1], [2], [3]])
  expect(luis.doc.getState().title).toBe("T1")
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(undo.undoStack.length).toBe(1)
  expect(undo.redoStack.length).toBe(0)
})

it("an undo, redo, undo chain made offline, with another client's edit meanwhile, ends with that client's value", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  update(() => {
    draft(ana.doc).title = "T1"
  })
  undo.undo()
  undo.redo()
  undo.undo()
  expect(ana.doc.getState().title).toBe("B")
  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  ana.line.setOnline(true)
  await settle()
  expect(appendsOf(ana)).toEqual([[1], [2], [3], [4]])
  expect(luis.doc.getState().title).toBe("Luis")
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(ana.rejected).toEqual([])
  expect(undo.redoStack.length).toBe(1)
})

it("undoing several offline steps sends the originals in one append and the undos in the next", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  update(() => {
    draft(ana.doc).title = "T1"
  })
  update(() => {
    draft(ana.doc).count = 1
  })
  undo.undo()
  undo.undo()
  ana.line.setOnline(true)
  await settle()
  expect(appendsOf(ana)).toEqual([
    [1, 2],
    [3, 4],
  ])
  expect(luis.doc.getState()).toMatchObject({ title: "B", count: 0 })
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an offline insert undone after another client edited the item removes it by key", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  update(() => {
    keyedList(draft(ana.doc).tasks, "id").insertAfter("a", { id: "n", title: "N" })
  })
  await settle()
  ana.line.setOnline(false)
  await settle()
  update(() => {
    keyedList(draft(luis.doc).tasks, "id").get("n")!.title = "N by Luis"
  })
  await settle()
  undo.undo()
  ana.line.setOnline(true)
  await settle()
  expect(ids(luis.doc)).toEqual(["a", "b"])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("undoing a counter edit whose original the log rejects leaves an empty tx with its number and drops the step", async () => {
  const atMostTen = (state: Tasks) => {
    if (state.count > 10) {
      failValidation("too many")
    }
  }
  const { ana, luis } = await twoClients({ validate: atMostTen })
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => {
    failures.push(failure)
  })
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "add", path: [], key: "count", by: 5 }])
  undo.undo()
  expect(ana.doc.getState().count).toBe(0)
  luis.doc.emit([{ kind: "add", path: [], key: "count", by: 8 }])
  await settle()

  ana.line.setOnline(true)
  await settle()
  // the original was rejected: 8 + 5 > 10. Its undo went out with no ops, with its number
  expect(ana.rejected.map(({ reason }) => reason)).toEqual(["validation"])
  expect(appendsOf(ana)).toEqual([[1], [2]])
  expect(luis.doc.getState().count).toBe(8)
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(undo.undoStack.length).toBe(0)
  expect(undo.redoStack.length).toBe(0)
  expect(failures).toMatchObject([{ direction: "undo", reason: "originalFailed", restored: false }])
  expect(ana.discarded).toEqual([])
})

it("an original that fails on one page of the read and applies again on the next is still undone", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  // Ana edits "b" by its key, and undoes it
  update(() => {
    keyedList(draft(ana.doc).tasks, "id").get("b")!.title = "B2"
  })
  undo.undo()
  // Luis takes "b" out and puts it back, in two entries
  update(() => {
    keyedList(draft(luis.doc).tasks, "id").remove("b")
  })
  update(() => {
    draft(luis.doc).tasks.push({ id: "b", title: "B again" })
  })
  await settle()

  // Ana reads the log one entry at a time: after the first one her edit does not apply
  ana.pageLimit = 1
  ana.line.setOnline(true)
  await settle()
  expect(luis.doc.getState().tasks).toEqual([
    { id: "a", title: "A" },
    { id: "b", title: "B again" },
  ])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(ana.rejected).toEqual([])
  expect(undo.redoStack.length).toBe(1)
})

it("an undo that grows above the largest entry while it waits is sent with no ops, and the step goes back", async () => {
  const { ana, luis } = await twoClients({ maxEntryBytes: 300 })
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => {
    failures.push(failure)
  })
  ana.line.setOnline(false)
  await settle()
  update(() => {
    draft(ana.doc).title = "B2"
  })
  undo.undo()
  // Luis puts a long title, which Ana's undo would have to put back
  const long = "x".repeat(500)
  update(() => {
    draft(luis.doc).title = long
  })
  await settle()

  ana.line.setOnline(true)
  await settle()
  expect(failures).toMatchObject([{ direction: "undo", reason: "tooLarge", restored: true }])
  // with no ops it waits for nothing: it went with its original
  expect(appendsOf(ana)).toEqual([[1, 2]])
  expect(luis.doc.getState().title).toBe("B2")
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(undo.undoStack.length).toBe(1)
  expect(undo.redoStack.length).toBe(0)
  expect(ana.rejected).toEqual([])
  expect(ana.discarded).toEqual([])
})

it("an undo whose original another client changed before it was decided is sent with no ops, and the step goes back", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => {
    failures.push(failure)
  })
  // Ana's edit is on the wire when the line drops; Luis changes the same value after it
  ana.line.loseNextAppendAnswer()
  update(() => {
    draft(ana.doc).title = "T1"
  })
  await settle()
  ana.line.setOnline(false)
  await settle()
  undo.undo()
  await settle()
  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()

  ana.line.setOnline(true)
  await settle()
  expect(failures).toMatchObject([{ direction: "undo", reason: "conflict", restored: true }])
  expect(luis.doc.getState().title).toBe("Luis")
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(appendsOf(ana)).toEqual([[1], [2]])
  expect(ana.rejected).toEqual([])
  expect(undo.undoStack.length).toBe(1)
})

it("an undo whose final ops are larger than an entry may be is sent with no ops, and what comes after it is still sent", async () => {
  const store = new StateSyncLogStore({ maxEntryBytes: 300 })
  const storeDoc = await store.createDoc<Tasks>({ initialState: initialTasks() })
  const open = async () => {
    const line = flakyConnection(storeDoc)
    const discarded: unknown[] = []
    const doc = await StateSyncLogDoc.load<Tasks>({
      connection: line,
      autoCommit: false,
      beforeDiscardLocalChanges: (info) => {
        discarded.push(info)
      },
    })
    await settle()
    return { doc, line, discarded }
  }
  const ana = await open()
  const luis = await open()
  onTestFinished(() => {
    ana.doc.dispose()
    luis.doc.dispose()
    store.dispose()
  })
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  const raw = storeDoc.createConnection()
  const append = ana.line.append
  let first = true
  ana.line.append = async (args) => {
    if (!first) return append(args)
    first = false
    // Ana's removal gets to the store after Luis made the item larger, and she hears of neither
    ana.line.setOnline(false)
    update(() => {
      const b = keyedList(draft(luis.doc).tasks, "id").get("b") as Record<string, string>
      b.x = "x".repeat(180)
    })
    update(() => {
      const b = keyedList(draft(luis.doc).tasks, "id").get("b") as Record<string, string>
      b.y = "y".repeat(180)
    })
    await settle()
    await raw.append(args)
    throw new StateSyncLogError("unavailable")
  }
  update(() => {
    keyedList(draft(ana.doc).tasks, "id").remove("b")
  })
  await settle()
  expect(undo.undo().kind).toBe("applied")
  update(() => {
    draft(ana.doc).count = 9
  })
  ana.line.setOnline(true)
  await settle()
  await settle()

  expect(luis.doc.getState().count).toBe(9)
  expect(ids(luis.doc)).toEqual(["a"])
  expect(failures.map(({ reason, restored }) => ({ reason, restored }))).toEqual([
    { reason: "tooLarge", restored: true },
  ])
  expect(ana.discarded).toEqual([])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an undo and a redo whose edit the log rejects leave no step behind", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([
    { kind: "expect", path: ["title"], value: "B" },
    { kind: "set", path: [], key: "title", value: "B2" },
  ])
  expect(undo.undo().kind).toBe("applied")
  expect(undo.redo().kind).toBe("applied")
  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()

  expect(undo.undoStack.length).toBe(0)
  expect(undo.redoStack.length).toBe(0)
  expect(
    failures.map(({ direction, reason, restored }) => ({ direction, reason, restored }))
  ).toEqual([
    { direction: "undo", reason: "originalFailed", restored: false },
    { direction: "redo", reason: "originalFailed", restored: false },
  ])
  expect(luis.doc.getState().title).toBe("Luis")
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("a redo made before the log decided an edit that expects what it wrote itself is applied", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([
    { kind: "set", path: [], key: "title", value: "T" },
    { kind: "expect", path: ["title"], value: "T" },
    { kind: "set", path: [], key: "count", value: 3 },
  ])
  expect(undo.undo().kind).toBe("applied")
  expect(undo.redo().kind).toBe("applied")
  expect(ana.doc.getState()).toMatchObject({ title: "T", count: 3 })
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(luis.doc.getState()).toMatchObject({ title: "T", count: 3 })
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an undo whose fate the log no longer tells is dropped, and the step it undid does not come back", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "add", path: [], key: "count", by: 5 }])
  await settle()
  // the undo gets to the store, its answer is lost, and a commit covers it
  ana.line.loseNextAppendAnswer()
  expect(undo.undo().kind).toBe("applied")
  await settle()
  ana.line.setOnline(false)
  await settle()
  await luis.doc.commit()
  ana.line.setOnline(true)
  await ana.doc.whenSynced()
  await settle()

  expect(ana.doc.getState().count).toBe(0)
  expect(undo.undoStack.length).toBe(0)
  expect(undo.redoStack.length).toBe(0)
  expect(undo.undo().kind).toBe("nothing")
  expect(ana.doc.getState().count).toBe(0)
})

it("a group with a tx whose fate the log no longer tells is dropped whole", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const group = undo.createGroup()
  ana.line.loseNextAppendAnswer()
  group.run(() => {
    ana.doc.emit([{ kind: "add", path: [], key: "count", by: 2 }])
  })
  await settle()
  ana.line.setOnline(false)
  await settle()
  group.run(() => {
    ana.doc.emit([{ kind: "add", path: [], key: "count", by: 3 }])
  })
  group.end()
  await luis.doc.commit()
  ana.line.setOnline(true)
  await ana.doc.whenSynced()
  await settle()

  expect(luis.doc.getState().count).toBe(5)
  expect(undo.undoStack.length).toBe(0)
  expect(undo.undo().kind).toBe("nothing")
})

it("an undo made offline that is disposed of before it is decided still takes what the log did into account", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  update(() => {
    draft(ana.doc).title = "B2"
  })
  undo.undo()
  undo.dispose()
  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  ana.line.setOnline(true)
  await settle()
  expect(appendsOf(ana)).toEqual([[1], [2]])
  expect(luis.doc.getState().title).toBe("Luis")
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an undo of an add made offline that is disposed of before it is decided keeps what another client added", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "add", path: [], key: "count", by: 5 }])
  undo.undo()
  undo.dispose()
  luis.doc.emit([{ kind: "add", path: [], key: "count", by: 2 }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  expect(appendsOf(ana)).toEqual([[1], [2]])
  expect(luis.doc.getState().count).toBe(2)
  expect(ana.rejected).toEqual([])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("a manager made right after another was disposed of records and undoes while the first one's undo waits", async () => {
  const { ana, luis } = await twoClients()
  const first = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  update(() => {
    draft(ana.doc).title = "B2"
  })
  first.undo()
  first.dispose()
  expect(first.undoStack.length + first.redoStack.length).toBe(0)

  const second = createUndoManager(ana.doc)
  update(() => {
    draft(ana.doc).count = 4
  })
  expect(second.undoStack.length).toBe(1)
  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  expect(second.undo().kind).toBe("applied")
  expect(ana.doc.getState().count).toBe(0)
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(luis.doc.getState()).toMatchObject({ title: "Luis", count: 0 })
  expect(second.redoStack.length).toBe(1)
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an undo whose final ops the validator refuses where they are placed fails as rejected", async () => {
  const validate = (state: Tasks) => {
    if (state.tasks.length > 2) {
      failValidation("two tasks at most")
    }
  }
  const { ana, luis } = await twoClients({ validate })
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  // Ana's removal gets to the log, but she does not hear so before she undoes it
  ana.line.loseNextAppendAnswer()
  update(() => {
    keyedList(draft(ana.doc).tasks, "id").remove("b")
  })
  await settle()
  expect(undo.undo().kind).toBe("applied")
  // Luis, after her removal, adds a task: putting hers back would make three
  luis.line.push({ kind: "behind" })
  await settle()
  update(() => {
    keyedList(draft(luis.doc).tasks, "id").push({ id: "c", title: "C" })
  })
  await settle()
  ana.line.push({ kind: "behind" })
  await settle()

  expect(failures.map(({ reason }) => reason)).toEqual(["rejected"])
  expect(ids(ana.doc)).toEqual(["a", "c"])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an undo whose edit turns out to have changed nothing, once decided, fails as its edit failed and leaves no step", async () => {
  const initial = initialTasks()
  initial.meta = { k: 1 }
  const { ana, luis } = await twoClients({}, initial)
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "delete", path: ["meta"], key: "k" }])
  expect(undo.undo().kind).toBe("applied")
  expect(ana.doc.getState().meta).toEqual({ k: 1 })
  // Luis took the key out first: Ana's removal does nothing, and so does what undoes it
  luis.doc.emit([{ kind: "delete", path: ["meta"], key: "k" }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()

  expect(
    failures.map(({ reason, direction, restored }) => ({ reason, direction, restored }))
  ).toEqual([{ reason: "originalFailed", direction: "undo", restored: false }])
  expect(undo.undoStack.length).toBe(0)
  expect(ana.doc.getState().meta).toEqual({})
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an edit made by a failure listener as the document places its pending txs is kept and sent", async () => {
  const initial = initialTasks()
  initial.meta = { k: 1 }
  const { ana, luis } = await twoClients({}, initial)
  const undo = createUndoManager(ana.doc)
  const states: unknown[] = []
  undo.subscribeFailure(() => {
    ana.doc.emit([{ kind: "set", path: [], key: "count", value: 9 }])
    states.push(ana.doc.getState().count)
  })
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "delete", path: ["meta"], key: "k" }])
  expect(undo.undo().kind).toBe("applied")
  luis.doc.emit([{ kind: "delete", path: ["meta"], key: "k" }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()

  expect(states).toEqual([9])
  expect(ana.doc.getState().count).toBe(9)
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
  expect(luis.doc.getState().count).toBe(9)
})

it("a step whose pending undo fails after clearUndoStack does not come back to the cleared stack", async () => {
  const initial = initialTasks()
  initial.meta = { k: 1 }
  const { ana, luis } = await twoClients({}, initial)
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "delete", path: ["meta"], key: "k" }])
  expect(undo.undo().kind).toBe("applied")
  undo.clearUndoStack()
  undo.clearRedoStack()
  // Luis takes the key out first: Ana's removal does nothing, and her undo fails
  luis.doc.emit([{ kind: "delete", path: ["meta"], key: "k" }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()

  expect(failures.map(({ restored }) => restored)).toEqual([false])
  expect(undo.undoStack.length).toBe(0)
  expect(undo.redoStack.length).toBe(0)
})

it("a step whose undo the log rejects after clearUndoStack does not come back to the cleared stack", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "T1" }])
  await settle()
  ana.line.setOnline(false)
  await settle()
  expect(undo.undo().kind).toBe("applied")
  undo.clearUndoStack()
  undo.clearRedoStack()
  // Luis changes the title before Ana's undo gets to the log: the log rejects it
  luis.doc.emit([{ kind: "set", path: [], key: "title", value: "L" }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()

  expect(failures.map(({ reason, restored }) => ({ reason, restored }))).toEqual([
    { reason: "rejected", restored: false },
  ])
  expect(undo.undoStack.length).toBe(0)
})

it("an undo of a decided key change that the log places after another client's item with that key does not rename that item", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  ana.doc.emit([{ kind: "set", path: ["tasks", { id: "b" }], key: "id", value: "z" }])
  await settle()
  ana.line.setOnline(false)
  await settle()
  // Luis's item with that key gets to the log before Ana's undo, which she makes without it
  luis.doc.emit([
    {
      kind: "splice",
      path: ["tasks"],
      index: 0,
      deleteCount: 0,
      inserts: [{ id: "z", title: "L" }],
    },
  ])
  await settle()
  expect(undo.undo().kind).toBe("applied")
  ana.line.setOnline(true)
  await settle()
  await settle()

  expect(luis.doc.getState().tasks).toEqual([
    { id: "z", title: "L" },
    { id: "a", title: "A" },
    { id: "z", title: "B" },
  ])
  expect(failures.map(({ reason }) => reason)).toEqual(["rejected"])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("a rename by key undone before it is decided, after another client's edit of the item ordered first, keeps that edit", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "set", path: ["tasks", { id: "a" }], key: "id", value: "z" }])
  expect(undo.undo().kind).toBe("applied")
  luis.doc.emit([{ kind: "set", path: ["tasks", { id: "a" }], key: "title", value: "L" }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(ana.doc.getState().tasks).toEqual([
    { id: "a", title: "L" },
    { id: "b", title: "B" },
  ])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("a rename by key undone before it is decided, after another client added an item with the old key ordered first, renames nothing back", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "set", path: ["tasks", { id: "a" }], key: "id", value: "z" }])
  expect(undo.undo().kind).toBe("applied")
  update(() => {
    draft(luis.doc).tasks.push({ id: "a", title: "Luis" })
  })
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(failures.map(({ reason }) => reason)).toEqual(["conflict"])
  expect(luis.doc.getState().tasks).toEqual([
    { id: "z", title: "A" },
    { id: "b", title: "B" },
    { id: "a", title: "Luis" },
  ])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})
