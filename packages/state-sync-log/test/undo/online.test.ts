import { expect, it, vi } from "vitest"
import { draft, failValidation, keyedList, update } from "../../src/index"
import { createUndoManager, type StateSyncLogUndoFailure } from "../../src/undo"
import { jsonCopy, settle } from "../utils"
import { converged, ids, initialTasks, type Tasks, twoClients } from "./helpers"

it("undoing a field edit by item key after another client inserted before the item undoes that item", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)

  // Ana changes the title of "b", by its key
  update(() => {
    const tasks = keyedList(draft(ana).tasks, "id")
    tasks.get("b")!.title = "B2"
  })
  await settle()
  // Luis inserts an item at the start
  update(() => {
    draft(luis).tasks.unshift({ id: "x", title: "X" })
  })
  await settle()
  expect(ids(ana)).toEqual(["x", "a", "b"])

  const result = undo.undo()
  expect(result.kind).toBe("applied")
  await settle()
  const expected = jsonCopy(initialTasks())
  expected.tasks.unshift({ id: "x", title: "X" })
  expect(ana.getState()).toEqual(expected)
  expect(luis.getState()).toEqual(expected)
  expect((await converged(ana, luis)).same).toBe(true)
})

it("a positional field edit whose item moved is not undone on another item: it is skipped", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)

  update(() => {
    draft(ana).tasks[1].title = "B2"
  })
  await settle()
  update(() => {
    draft(luis).tasks.unshift({ id: "x", title: "X" })
  })
  await settle()

  expect(undo.canUndo).toBe(false)
  const result = undo.undo()
  expect(result.kind).toBe("nothing")
  expect(result.skipped).toHaveLength(1)
  // "a" was not corrupted, "b" keeps its title
  expect(ana.getState().tasks).toEqual([
    { id: "x", title: "X" },
    { id: "a", title: "A" },
    { id: "b", title: "B2" },
  ])
  expect(undo.undoStack.length).toBe(1)
})

it("undo then redo of a decided edit gives back the edit, and every client agrees", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  update(() => {
    draft(ana).title = "T1"
  })
  await settle()
  expect(undo.undoStack.length).toBe(1)
  expect(undo.canUndo).toBe(true)
  expect(undo.canRedo).toBe(false)

  expect(undo.undo().kind).toBe("applied")
  expect(ana.getState().title).toBe("B")
  expect(undo.undoStack.length).toBe(0)
  expect(undo.redoStack.length).toBe(1)
  expect(undo.canRedo).toBe(true)
  await settle()
  expect(luis.getState().title).toBe("B")

  expect(undo.redo().kind).toBe("applied")
  expect(ana.getState().title).toBe("T1")
  await settle()
  expect(luis.getState().title).toBe("T1")
  expect(undo.undoStack.length).toBe(1)
  expect(undo.redoStack.length).toBe(0)
  expect((await converged(ana, luis)).same).toBe(true)
})

it("undoing a set whose value another client changed since is a conflict: the step is skipped", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  update(() => {
    draft(ana).title = "T1"
  })
  await settle()
  update(() => {
    draft(luis).title = "Luis"
  })
  await settle()
  expect(undo.canUndo).toBe(false)
  expect(undo.undo().kind).toBe("nothing")
  expect(ana.getState().title).toBe("Luis")
})

it("undo skips the steps that cannot be applied and undoes the first one that can", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  update(() => {
    draft(ana).count = 1
  })
  update(() => {
    draft(ana).title = "T1"
  })
  await settle()
  update(() => {
    draft(luis).title = "Luis"
  })
  await settle()

  const result = undo.undo()
  expect(result.kind).toBe("applied")
  if (result.kind !== "applied") {
    return
  }
  expect(result.skipped).toHaveLength(1)
  expect(ana.getState().count).toBe(0)
  expect(ana.getState().title).toBe("Luis")
  // the skipped step stays where it was
  expect(undo.undoStack.length).toBe(1)
  expect(undo.undoStack[0].txIds).toEqual(result.skipped[0].step.txIds)
  expect(undo.redoStack.length).toBe(1)

  // redo skips and continues too
  update(() => {
    draft(luis).count = 5
  })
  await settle()
  expect(undo.canRedo).toBe(false)
  expect(undo.redo().kind).toBe("nothing")
})

it("undo skips a step whose undo the rules reject now, and undoes the next one", async () => {
  // "B" is only a title while nothing is counted
  const validate = (state: Tasks) => {
    if (state.title === "B" && state.count > 0) {
      failValidation("B is taken")
    }
  }
  const { ana, luis } = (await twoClients({ validate })).docs
  const undo = createUndoManager(ana)
  update(() => {
    draft(ana).meta.k = 1
  })
  update(() => {
    draft(ana).title = "T1"
  })
  await settle()
  update(() => {
    draft(luis).count = 1
  })
  await settle()
  // the guards pass: canUndo does not run the rules
  expect(undo.canUndo).toBe(true)
  const result = undo.undo()
  expect(result.kind).toBe("applied")
  expect(result.skipped).toHaveLength(1)
  expect(ana.getState()).toMatchObject({ title: "T1", meta: {} })
  expect(undo.undoStack.length).toBe(1)
})

it("a new recorded edit empties the redo stack, and maxSteps caps each stack", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana, { maxSteps: 2 })
  for (let i = 1; i <= 3; i++) {
    update(() => {
      draft(ana).count = i
    })
  }
  expect(undo.undoStack.length).toBe(2)
  undo.undo()
  undo.undo()
  expect(ana.getState().count).toBe(1)
  expect(undo.undoStack.length).toBe(0)
  expect(undo.redoStack.length).toBe(2)
  expect(undo.undo().kind).toBe("nothing")
  update(() => {
    draft(ana).title = "new"
  })
  expect(undo.redoStack.length).toBe(0)
  expect(undo.undoStack.length).toBe(1)
  await settle()
})

it("withoutUndo does not record, and withGroup and createGroup record several txs as one step", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  undo.withoutUndo(() => {
    update(() => {
      draft(ana).count = 10
    })
  })
  expect(undo.undoStack.length).toBe(0)

  undo.withGroup(() => {
    update(() => {
      draft(ana).title = "one"
    })
    update(() => {
      draft(ana).title = "two"
    })
  })
  expect(undo.undoStack.length).toBe(1)
  expect(undo.undoStack[0].txIds).toHaveLength(2)

  const group = undo.createGroup()
  group.run(() => {
    update(() => {
      draft(ana).count = 11
    })
  })
  group.run(() => {
    update(() => {
      draft(ana).count = 12
    })
  })
  group.end()
  expect(undo.undoStack.length).toBe(2)
  expect(() => group.run(() => {})).toThrow(TypeError)
  await settle()

  undo.undo()
  expect(ana.getState().count).toBe(10)
  undo.undo()
  expect(ana.getState().title).toBe("B")
  await settle()
  expect(luis.getState().title).toBe("B")
  expect(luis.getState().count).toBe(10)
  undo.redo()
  expect(ana.getState().title).toBe("two")
})

it("a group whose txs were edited by others between them conflicts as a whole: nothing of it is undone", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  const group = undo.createGroup()
  group.run(() => {
    update(() => {
      draft(ana).count = 1
    })
  })
  await settle()
  update(() => {
    draft(luis).title = "Luis"
  })
  await settle()
  group.run(() => {
    update(() => {
      draft(ana).title = "Ana"
    })
  })
  group.end()
  await settle()
  update(() => {
    draft(luis).title = "Luis again"
  })
  await settle()
  expect(undo.undo().kind).toBe("nothing")
  expect(ana.getState()).toMatchObject({ count: 1, title: "Luis again" })
})

it("undoing an insert that another client edited removes the item by key, and redo brings it back with that edit", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  update(() => {
    keyedList(draft(ana).tasks, "id").insertAfter("a", { id: "n", title: "N" })
  })
  await settle()
  update(() => {
    keyedList(draft(luis).tasks, "id").get("n")!.title = "N by Luis"
  })
  await settle()

  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ids(ana)).toEqual(["a", "b"])
  expect(ids(luis)).toEqual(["a", "b"])

  expect(undo.redo().kind).toBe("applied")
  await settle()
  expect(luis.getState().tasks).toEqual([
    { id: "a", title: "A" },
    { id: "n", title: "N by Luis" },
    { id: "b", title: "B" },
  ])
  expect((await converged(ana, luis)).same).toBe(true)
})

it("undoing a removal by key puts the item back next to its old neighbour, after others inserted", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  update(() => {
    keyedList(draft(ana).tasks, "id").remove("b")
  })
  await settle()
  update(() => {
    draft(luis).tasks.unshift({ id: "x", title: "X" })
  })
  await settle()
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ids(luis)).toEqual(["x", "a", "b"])

  // redo takes it out again; undo again needs that no item has its key
  undo.redo()
  await settle()
  expect(ids(luis)).toEqual(["x", "a"])
  update(() => {
    draft(luis).tasks.push({ id: "b", title: "another b" })
  })
  await settle()
  expect(undo.undo().kind).toBe("nothing")
})

it("undoing a keyed move puts the item back before its old next neighbour, after others inserted", async () => {
  const initial = initialTasks()
  initial.tasks.push({ id: "c", title: "C" })
  const { ana, luis } = (await twoClients({}, initial)).docs
  const undo = createUndoManager(ana)
  update(() => {
    keyedList(draft(ana).tasks, "id").move("a", { after: "c" })
  })
  await settle()
  expect(ids(ana)).toEqual(["b", "c", "a"])
  update(() => {
    draft(luis).tasks.unshift({ id: "x", title: "X" })
  })
  await settle()
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ids(luis)).toEqual(["x", "a", "b", "c"])
  undo.redo()
  await settle()
  expect(ids(luis)).toEqual(["x", "b", "c", "a"])
  expect((await converged(ana, luis)).same).toBe(true)
})

it("a counter edit undone after another client added to it subtracts what it added", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "add", path: [], key: "count", by: 3 }])
  await settle()
  luis.emit([{ kind: "add", path: [], key: "count", by: 10 }])
  await settle()
  undo.undo()
  await settle()
  expect(luis.getState().count).toBe(10)
})

it("attachedState is saved as a step starts and ends and restored on undo and redo", async () => {
  const { ana } = (await twoClients()).docs
  let selection = "none"
  const undo = createUndoManager(ana, {
    attachedState: {
      save: () => selection,
      restore: (saved) => {
        selection = saved
      },
    },
  })
  selection = "title"
  update(() => {
    draft(ana).title = "T1"
  })
  selection = "count"
  update(() => {
    draft(ana).count = 1
  })
  selection = "elsewhere"
  undo.undo()
  expect(selection).toBe("count")
  undo.undo()
  expect(selection).toBe("title")
  undo.redo()
  expect(selection).toBe("count")
  undo.redo()
  expect(selection).toBe("elsewhere")
  await settle()
})

it("the stacks are emptied when the document stops, and subscribers hear of every change", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  let heard = 0
  undo.subscribe(() => {
    heard++
  })
  update(() => {
    draft(ana).title = "T1"
  })
  expect(heard).toBeGreaterThan(0)
  expect(undo.undoStack.length).toBe(1)
  ana.dispose()
  expect(undo.undoStack.length).toBe(0)
  expect(undo.canUndo).toBe(false)
})

it("a second manager on the same document throws until the first is disposed", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  expect(() => createUndoManager(ana)).toThrow(TypeError)
  undo.dispose()
  expect(() => createUndoManager(ana)).not.toThrow()
})

it("two clients that each add an item at the end by key each undo their own, whatever the other added after", async () => {
  const { ana, luis } = (await twoClients()).docs
  const anaUndo = createUndoManager(ana)
  const luisUndo = createUndoManager(luis)
  update(() => {
    keyedList(draft(ana).tasks, "id").push({ id: "c", title: "C" })
  })
  await settle()
  update(() => {
    keyedList(draft(luis).tasks, "id").push({ id: "d", title: "D" })
  })
  await settle()
  expect(ids(ana)).toEqual(["a", "b", "c", "d"])

  expect(anaUndo.undo().kind).toBe("applied")
  await settle()
  expect(ids(luis)).toEqual(["a", "b", "d"])
  expect(luisUndo.undo().kind).toBe("applied")
  await settle()
  expect(ids(ana)).toEqual(["a", "b"])
  // and back, by key too
  update(() => {
    keyedList(draft(luis).tasks, "id").unshift({ id: "x", title: "X" })
  })
  await settle()
  expect(anaUndo.redo().kind).toBe("applied")
  await settle()
  expect(ids(luis)).toEqual(["x", "a", "b", "c"])
  expect((await converged(ana, luis)).same).toBe(true)
})

it("the undo of removing the only item of a list puts it back by key, so its redo takes it out by key after another client inserted", async () => {
  const initial = initialTasks()
  initial.tasks = [{ id: "a", title: "A" }]
  const { ana, luis } = (await twoClients({}, initial)).docs
  const undo = createUndoManager(ana)
  update(() => {
    keyedList(draft(ana).tasks, "id").remove("a")
  })
  await settle()
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ids(luis)).toEqual(["a"])
  update(() => {
    draft(luis).tasks.unshift({ id: "x", title: "X" })
  })
  await settle()
  expect(undo.redo().kind).toBe("applied")
  await settle()
  expect(ids(luis)).toEqual(["x"])
  expect((await converged(ana, luis)).same).toBe(true)
})

it("an undo that would change nothing now is skipped, and the step under it is undone", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  update(() => {
    draft(ana).title = "T"
  })
  update(() => {
    draft(ana).meta.obj = { a: 1 }
  })
  update(() => {
    draft(ana).tasks.push({ id: "c", title: "C" })
  })
  await settle()
  // Luis takes out what Ana's last edits put in
  update(() => {
    delete draft(luis).meta.obj
    draft(luis).tasks.pop()
  })
  await settle()

  const result = undo.undo()
  expect(result.kind).toBe("applied")
  expect(result.kind === "applied" && result.skipped.length).toBe(2)
  expect(ana.getState().title).toBe("B")
  expect(undo.redoStack.length).toBe(1)
  expect(undo.canRedo).toBe(true)
})

it("undoing a keyed move after another client moved the same item again is a conflict, not an overwrite", async () => {
  const initial = initialTasks()
  initial.tasks.push({ id: "c", title: "C" }, { id: "d", title: "D" })
  const { ana, luis } = (await twoClients({}, initial)).docs
  const undo = createUndoManager(ana)
  update(() => {
    keyedList(draft(ana).tasks, "id").move("b", { after: "d" })
  })
  await settle()
  update(() => {
    keyedList(draft(luis).tasks, "id").move("b", { before: "d" })
  })
  await settle()
  expect(ids(ana)).toEqual(["a", "c", "b", "d"])
  expect(undo.canUndo).toBe(false)
  expect(undo.undo().kind).toBe("nothing")
  expect(ids(ana)).toEqual(["a", "c", "b", "d"])
})

it("undoing a keyed move whose old left neighbour is gone puts the item back before its old right neighbour", async () => {
  const initial = initialTasks()
  initial.tasks.push({ id: "c", title: "C" }, { id: "d", title: "D" })
  const { ana, luis } = (await twoClients({}, initial)).docs
  const undo = createUndoManager(ana)
  update(() => {
    keyedList(draft(ana).tasks, "id").move("b", { after: "d" })
  })
  await settle()
  update(() => {
    keyedList(draft(luis).tasks, "id").remove("a")
  })
  await settle()
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ids(luis)).toEqual(["b", "c", "d"])
  expect((await converged(ana, luis)).same).toBe(true)
})

it("undoing a group of keyed moves checks each move against the list the undo of the later ones leaves", async () => {
  const initial = initialTasks()
  initial.tasks.push({ id: "c", title: "C" })
  const { ana, luis } = (await twoClients({}, initial)).docs
  const undo = createUndoManager(ana)
  undo.withGroup(() => {
    update(() => {
      keyedList(draft(ana).tasks, "id").move("a", { after: "b" })
    })
    update(() => {
      keyedList(draft(ana).tasks, "id").move("b", { after: "c" })
    })
  })
  await settle()
  expect(ids(ana)).toEqual(["a", "c", "b"])

  expect(undo.canUndo).toBe(true)
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ids(luis)).toEqual(["a", "b", "c"])
  expect((await converged(ana, luis)).same).toBe(true)
})

it("undoing two keyed removals of one tx puts the first item back next to the second one, which its undo put back", async () => {
  const initial = initialTasks()
  initial.tasks.push({ id: "c", title: "C" }, { id: "d", title: "D" })
  const { ana, luis } = (await twoClients({}, initial)).docs
  const undo = createUndoManager(ana)
  update(() => {
    const tasks = keyedList(draft(ana).tasks, "id")
    tasks.remove("b")
    tasks.remove("c")
  })
  await settle()
  update(() => {
    keyedList(draft(luis).tasks, "id").remove("a")
  })
  await settle()
  expect(ids(ana)).toEqual(["d"])

  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ids(luis)).toEqual(["b", "c", "d"])
  expect((await converged(ana, luis)).same).toBe(true)
})

it("a step whose undo failed and that maxSteps pushes out at once is reported as not restored", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc, { maxSteps: 2 })
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  update(() => {
    draft(ana.doc).count = 1
  })
  await settle()
  // the edit gets to the store, its answer is lost
  ana.line.loseNextAppendAnswer()
  update(() => {
    draft(ana.doc).title = "B2"
  })
  await settle()
  ana.line.setOnline(false)
  await settle()
  expect(undo.undo().kind).toBe("applied")
  update(() => {
    draft(ana.doc).meta.k = 1
  })
  update(() => {
    draft(ana.doc).meta.j = 2
  })
  update(() => {
    draft(luis.doc).title = "Luis"
  })
  await settle()
  ana.line.setOnline(true)
  await settle()

  expect(failures.map(({ reason, restored }) => ({ reason, restored }))).toEqual([
    { reason: "conflict", restored: false },
  ])
  expect(undo.undoStack.map(({ txIds }) => txIds.length)).toEqual([1, 1])
  expect(undo.undoStack.some((step) => step === failures[0].step)).toBe(false)
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("maxSteps must be a whole number of 0 or more", async () => {
  const { ana } = (await twoClients()).docs
  for (const maxSteps of [-1, 1.5, Number.NaN]) {
    expect(() => createUndoManager(ana, { maxSteps })).toThrow(TypeError)
  }
  expect(() => createUndoManager(ana, { maxSteps: 0 }).dispose()).not.toThrow()
})

it("the state attached to a step is saved as it ends once the handler that edited has returned", async () => {
  const { ana } = (await twoClients()).docs
  let selection = "start"
  const undo = createUndoManager<Tasks, string>(ana, {
    attachedState: {
      save: () => selection,
      restore: (saved) => {
        selection = saved
      },
    },
  })
  update(() => {
    draft(ana).title = "typed"
  })
  selection = "caret after typed"
  await settle()
  // the user clicks somewhere else, then undoes and redoes
  selection = "elsewhere"
  undo.undo()
  expect(selection).toBe("start")
  undo.redo()
  expect(selection).toBe("caret after typed")

  // a group is saved as it ends
  const group = undo.createGroup()
  group.run(() => {
    update(() => {
      draft(ana).count = 1
    })
  })
  selection = "in the group"
  group.end()
  selection = "after the group"
  undo.undo()
  expect(selection).toBe("caret after typed")
  undo.redo()
  expect(selection).toBe("in the group")
})

it("a document listener that edits while an undo is emitted records its edit as a step, and nothing waits for good", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  update(() => {
    draft(ana.doc).title = "B2"
  })
  let once = true
  ana.doc.subscribe(() => {
    if (once) {
      once = false
      ana.doc.emit([{ kind: "set", path: [], key: "count", value: 9 }])
    }
  })
  expect(undo.undo().kind).toBe("applied")
  expect(undo.undoStack.length).toBe(1)
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(ana.appends.map(({ seqs }) => seqs)).toEqual([[1], [2, 3]])
  expect(ana.doc.getStatus().pendingTxs).toBe(0)
  expect(luis.doc.getState().title).toBe("B")
  expect(luis.doc.getState().count).toBe(9)
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(luis.doc.getState().count).toBe(0)
})

it("an undo listener, a failure listener or attachedState that throws does not break the document", async () => {
  const caught: unknown[] = []
  const queue = globalThis.queueMicrotask
  const spy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((task) =>
    queue(() => {
      try {
        task()
      } catch (error) {
        caught.push(error)
      }
    })
  )
  // the callbacks stop throwing before the spy goes, as the cleanup still notifies them
  let callbacksThrow = true
  try {
    const { ana, luis } = await twoClients()
    let throwing = true
    const undo = createUndoManager(ana.doc, {
      attachedState: {
        save: () => {
          if (throwing) throw new Error("save")
          return "saved"
        },
        restore: () => {
          if (callbacksThrow) throw new Error("restore")
        },
      },
    })
    undo.subscribe(() => {
      if (callbacksThrow) throw new Error("listener")
    })
    undo.subscribeFailure(() => {
      if (callbacksThrow) throw new Error("failure listener")
    })
    update(() => {
      draft(ana.doc).title = "T"
    })
    expect(ana.doc.getState().title).toBe("T")
    await settle()
    expect(luis.doc.getState().title).toBe("T")
    // the step is recorded, with nothing saved
    expect(undo.undoStack).toHaveLength(1)
    throwing = false

    // an undo that fails, as Luis changes what it undoes between the edit and the undo
    ana.line.loseNextAppendAnswer()
    update(() => {
      draft(ana.doc).count = 1
    })
    await settle()
    ana.line.setOnline(false)
    await settle()
    expect(undo.undo().kind).toBe("applied")
    update(() => {
      draft(luis.doc).count = 5
    })
    await settle()
    ana.line.setOnline(true)
    await settle()
    expect(ana.doc.getStatus().stopped).toBeNull()
    expect(luis.doc.getState().count).toBe(5)
    expect((await converged(ana.doc, luis.doc)).same).toBe(true)
    expect(caught.map((error) => (error as Error).message)).toEqual(
      expect.arrayContaining(["listener", "failure listener", "save", "restore"])
    )
  } finally {
    callbacksThrow = false
    spy.mockRestore()
  }
})

it("undoing an insert by key of an item whose key the list had already takes out the new item, not the old one", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  update(() => {
    keyedList(draft(ana).tasks, "id").push({ id: "a", title: "new" })
  })
  await settle()
  expect(undo.undo().kind).toBe("applied")
  expect(ana.getState().tasks).toEqual(initialTasks().tasks)
})

it("undoing a removal by key of an item whose key another item of the list has puts it back", async () => {
  const initial = initialTasks()
  initial.tasks.push({ id: "a", title: "A2" })
  const { ana } = (await twoClients({}, initial)).docs
  const undo = createUndoManager(ana)
  update(() => {
    keyedList(draft(ana).tasks, "id").remove("a")
  })
  await settle()
  expect(undo.undo().kind).toBe("applied")
  expect(ana.getState().tasks).toEqual(initial.tasks)
})

it("an edit added to a group's step empties the redo stack, even when the step was already on the stack", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  await settle()
  const group = undo.createGroup()
  group.run(() => ana.emit([{ kind: "set", path: [], key: "title", value: "X" }]))
  await settle()
  luis.emit([{ kind: "set", path: [], key: "title", value: "Y" }])
  await settle()
  // the group's step conflicts: the undo skips it and undoes the edit under it
  expect(undo.undo().kind).toBe("applied")
  expect(ana.getState().count).toBe(0)
  group.run(() => ana.emit([{ kind: "set", path: ["meta"], key: "z", value: 1 }]))
  group.end()

  expect(undo.redoStack.length).toBe(0)
  expect(undo.redo().kind).toBe("nothing")
  expect(ana.getState().count).toBe(0)
})

it("an edit of a group whose step a redo went above starts a new step on top", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  await settle()
  const group = undo.createGroup()
  group.run(() => ana.emit([{ kind: "set", path: [], key: "title", value: "X" }]))
  await settle()
  luis.emit([{ kind: "set", path: [], key: "title", value: "Y" }])
  await settle()
  // the group's step conflicts: the undo skips it, and the redo goes above it
  expect(undo.undo().kind).toBe("applied")
  expect(undo.redo().kind).toBe("applied")
  expect(ana.getState().count).toBe(1)
  group.run(() => ana.emit([{ kind: "set", path: [], key: "count", value: 2 }]))
  group.end()

  // the last edit is undone first
  expect(undo.undo().kind).toBe("applied")
  expect(ana.getState().count).toBe(1)
})

it("an edit of the key of an item named by that key is undone and redone on the item", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "set", path: ["tasks", { id: "a" }], key: "id", value: "z" }])
  await settle()
  expect(ids(ana)).toEqual(["z", "b"])

  expect(undo.undo().kind).toBe("applied")
  expect(ids(ana)).toEqual(["a", "b"])
  await settle()
  expect(undo.redo().kind).toBe("applied")
  expect(ids(ana)).toEqual(["z", "b"])
  await settle()
  expect((await converged(ana, luis)).same).toBe(true)
})

it("undoing a change of an item's key to one another item has is skipped, not done on the other item", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "set", path: ["tasks", { id: "b" }], key: "id", value: "a" }])
  await settle()
  expect(ana.getState().tasks).toEqual([
    { id: "a", title: "A" },
    { id: "a", title: "B" },
  ])
  expect(undo.undo().kind).toBe("nothing")
  expect(ids(ana)).toEqual(["a", "a"])
})

it("attachedState.restore is called on the object it belongs to", async () => {
  const { ana } = (await twoClients()).docs
  class Selection {
    restored: unknown[] = []
    save() {
      return ana.getState().title
    }
    restore(saved: string) {
      this.restored.push(saved)
    }
  }
  const selection = new Selection()
  const undo = createUndoManager(ana, { attachedState: selection })
  ana.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  await settle()
  expect(undo.undo().kind).toBe("applied")
  expect(selection.restored).toHaveLength(1)
})

it("undoing a change of an item's key after another client added an item with that key leaves the other item alone", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "set", path: ["tasks", { id: "b" }], key: "id", value: "z" }])
  await settle()
  luis.emit([
    {
      kind: "splice",
      path: ["tasks"],
      index: 0,
      deleteCount: 0,
      inserts: [{ id: "z", title: "L" }],
    },
  ])
  await settle()
  expect(ana.getState().tasks).toEqual([
    { id: "z", title: "L" },
    { id: "a", title: "A" },
    { id: "z", title: "B" },
  ])

  expect(undo.undo().kind).toBe("nothing")
  await settle()
  expect(ids(luis)).toEqual(["z", "a", "z"])
})

it("an edit attachedState.restore makes as an undo restores the selection is not recorded, and the undo can be redone", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana, {
    attachedState: {
      save: () => "selection",
      restore: (saved) => {
        ana.emit([{ kind: "set", path: ["meta"], key: "selection", value: saved }])
      },
    },
  })
  ana.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  await settle()
  expect(undo.undo().kind).toBe("applied")
  expect(ana.getState().meta).toEqual({ selection: "selection" })
  expect(undo.canRedo).toBe(true)
  expect(undo.redo().kind).toBe("applied")
  expect(ana.getState().title).toBe("X")
})

it("undoing a decided change of an item's key keeps what another client changed in the item since", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "set", path: ["tasks", { id: "a" }], key: "id", value: "z" }])
  await settle()
  luis.emit([{ kind: "set", path: ["tasks", { id: "z" }], key: "title", value: "L" }])
  await settle()

  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(luis.getState().tasks[0]).toEqual({ id: "a", title: "L" })
  expect((await converged(ana, luis)).same).toBe(true)
})

it("a set of a key that another item shares to the value it has does not keep the rest of its tx from being undone", async () => {
  const initial = initialTasks()
  initial.tasks.push({ id: "a", title: "A2" })
  const { ana } = (await twoClients({}, initial)).docs
  const undo = createUndoManager(ana)
  ana.emit([
    { kind: "set", path: ["tasks", { id: "b" }], key: "title", value: "X" },
    { kind: "set", path: ["tasks", { id: "a" }], key: "id", value: "a" },
  ])
  await settle()
  expect(undo.undo().kind).toBe("applied")
  expect(ana.getState().tasks).toEqual(initial.tasks)
})

it("undoing a key change whose old key another item has since is skipped, so no two items share it", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "set", path: ["tasks", { id: "a" }], key: "id", value: "z" }])
  await settle()
  luis.emit([
    {
      kind: "splice",
      path: ["tasks"],
      index: "end",
      deleteCount: 0,
      inserts: [{ id: "a", title: "L" }],
    },
  ])
  await settle()

  expect(undo.undo().kind).toBe("nothing")
  expect(ids(ana)).toEqual(["z", "b", "a"])
})

it("a set of a unique item key to the key it has does not keep the rest of its tx from being undone", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([
    { kind: "set", path: ["tasks", { id: "a" }], key: "id", value: "a" },
    { kind: "set", path: ["tasks", { id: "b" }], key: "title", value: "X" },
  ])
  await settle()
  expect(undo.undo().kind).toBe("applied")
  expect(ana.getState().tasks).toEqual(initialTasks().tasks)
})

it("a change of an item's key to a value that is no key cannot be undone, not even on another item with the old key", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([
    { kind: "set", path: ["tasks", { id: "b" }], key: "title", value: "X" },
    { kind: "set", path: ["tasks", { id: "b" }], key: "id", value: null },
  ])
  await settle()
  luis.emit([
    {
      kind: "splice",
      path: ["tasks"],
      index: "end",
      deleteCount: 0,
      inserts: [{ id: "b", title: "X" }],
    },
  ])
  await settle()

  expect(undo.undo().kind).toBe("nothing")
  expect(luis.getState().tasks).toEqual([
    { id: "a", title: "A" },
    { id: null, title: "X" },
    { id: "b", title: "X" },
  ])
})

it("a change of the key of one of two items that shared it is undone only once no other item has that key", async () => {
  const initial = initialTasks()
  initial.tasks.push({ id: "a", title: "A2" })
  const { ana, luis } = (await twoClients({}, initial)).docs
  const undo = createUndoManager(ana)
  ana.emit([
    { kind: "set", path: ["tasks", { id: "b" }], key: "title", value: "X" },
    { kind: "set", path: ["tasks", { id: "a" }], key: "id", value: "z" },
  ])
  await settle()

  expect(undo.canUndo).toBe(false)
  expect(undo.undo().kind).toBe("nothing")
  luis.emit([{ kind: "splice", path: ["tasks"], index: 2, deleteCount: 1, inserts: [] }])
  await settle()

  expect(undo.canUndo).toBe(true)
  expect(undo.undo().kind).toBe("applied")
  expect((await converged(ana, luis)).same).toBe(true)
  expect(luis.getState().tasks).toEqual(initialTasks().tasks)
})

it("a group whose step was undone, failed and came back starts a new step with its next edit", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const group = undo.createGroup()
  try {
    group.run(() => {
      ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
    })
    await settle()
    ana.line.setOnline(false)
    await settle()
    expect(undo.undo().kind).toBe("applied")
    luis.doc.emit([{ kind: "set", path: [], key: "title", value: "L" }])
    await settle()
    ana.line.setOnline(true)
    await settle()
    // the undo failed, as Luis changed the title first: the step is back
    expect(undo.undoStack.length).toBe(1)
    group.run(() => {
      ana.doc.emit([{ kind: "set", path: [], key: "count", value: 2 }])
    })
  } finally {
    group.end()
  }
  await settle()
  expect(undo.undoStack.map(({ txIds }) => txIds.length)).toEqual([1, 1])
})

it("attachedState that saved undefined as a step started gets undefined back when it is undone", async () => {
  const { ana } = await twoClients()
  let selection: number | undefined
  const restored: (number | undefined)[] = []
  const undo = createUndoManager<Tasks, number | undefined>(ana.doc, {
    attachedState: {
      save: () => selection,
      restore: (saved) => {
        restored.push(saved)
        selection = saved
      },
    },
  })
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  selection = 42
  await settle()
  expect(undo.undo().kind).toBe("applied")
  expect(restored).toEqual([undefined])
  expect(selection).toBeUndefined()
})

it("undo after canUndo on the same view works out the step's ops once, and again once the view changed", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  await settle()
  const opsNow = vi.spyOn(undo as unknown as { opsNow: () => unknown }, "opsNow")
  expect(undo.canUndo).toBe(true)
  expect(undo.undo().kind).toBe("applied")
  expect(opsNow).toHaveBeenCalledTimes(1)
  await settle()

  opsNow.mockClear()
  expect(undo.canUndo).toBe(true)
  luis.doc.emit([{ kind: "set", path: ["meta"], key: "k", value: 1 }])
  await settle()
  expect(undo.undo().kind).toBe("applied")
  expect(opsNow).toHaveBeenCalledTimes(2)
  await settle()
  expect(ana.doc.getState().title).toBe("B")
})

it("an undo that canUndo found but the validator refuses is skipped for the step under it", async () => {
  let refuseTitle = false
  const validate = (state: Tasks) => {
    if (refuseTitle && state.title === "B") {
      failValidation("not B")
    }
  }
  const { ana } = await twoClients({ validate })
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  await settle()
  refuseTitle = true
  expect(undo.canUndo).toBe(true)
  const result = undo.undo()
  expect(result.kind).toBe("applied")
  expect(result.skipped).toHaveLength(1)
  await settle()
  expect(ana.doc.getState()).toMatchObject({ count: 0, title: "X" })
})
