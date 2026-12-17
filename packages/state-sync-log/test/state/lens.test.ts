import { describe, expect, it } from "vitest"
import {
  check,
  computed,
  draft,
  failValidation,
  isStateSyncLogError,
  lens,
  reaction,
  StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"

type Task = { id: string; title: string; done: boolean; owner: { name: string } }
type Board = { name: string; tasks: Task[]; byId: Record<string, Task> }

async function open() {
  const store = new StateSyncLogStore()
  const task = (id: string, title: string): Task => ({
    id,
    title,
    done: false,
    owner: { name: "Ann" },
  })
  const storeDoc = await store.createDoc<Board>({
    initialState: {
      name: "home",
      tasks: [task("a", "bread"), task("b", "milk")],
      byId: { x: task("x", "eggs") },
    },
  })
  const load = () =>
    StateSyncLogDoc.load<Board>({
      connection: storeDoc.createConnection(),
      validate: (board) => {
        for (const item of board.tasks) {
          if (item.title === "") failValidation("a task needs a title")
        }
      },
    })
  return { doc: await load(), load }
}

describe("lens", () => {
  it("gives what is at its place now, the object of the state itself", async () => {
    const { doc } = await open()
    const task = lens(doc, (board) => board.byId.x)
    expect(task()).toBe(doc.getState().byId.x)
    update(() => {
      draft(doc).byId.x.title = "six eggs"
    })
    expect(task()).toBe(doc.getState().byId.x)
    expect(task().title).toBe("six eggs")
  })

  it("is on an item wherever the item is", async () => {
    const { doc } = await open()
    const task = lens(doc, (board) => board.tasks.find((item) => item.id === "b"))
    update(() => {
      draft(doc).tasks.unshift({ id: "c", title: "eggs", done: false, owner: { name: "Bob" } })
    })
    update(() => {
      draft(task).done = true
    })
    expect(doc.getState().tasks.map((item) => item.done)).toEqual([false, false, true])
  })

  it("is made from another lens", async () => {
    const { doc } = await open()
    const task = lens(doc, (board) => board.tasks.find((item) => item.id === "a"))
    const owner = lens(task, (found) => found?.owner)

    expect(owner()).toBe(doc.getState().tasks[0].owner)
    update(() => {
      draft(owner).name = "Bo"
    })
    expect(doc.getState().tasks[0].owner.name).toBe("Bo")
    expect(doc.getState().tasks[1].owner.name).toBe("Ann")
    expect(owner()?.name).toBe("Bo")
  })

  it("is something to make computed values and reactions from, by what they read of it", async () => {
    const { doc } = await open()
    const task = lens(doc, (board) => board.byId.x)
    let runs = 0
    const title = computed(task, (found) => {
      runs++
      return found.title
    })
    const heard: boolean[] = []
    reaction(
      task,
      (found) => found.done,
      (done) => heard.push(done)
    )

    expect(title()).toBe("eggs")
    update(() => {
      draft(task).done = true
    })
    expect(heard).toEqual([true])
    expect(title()).toBe("eggs")
    expect(runs).toBe(1)

    update(() => {
      draft(task).title = "six eggs"
    })
    expect(title()).toBe("six eggs")
    expect(heard).toEqual([true])
  })

  it("is only on an object of the state: not on a copy of one, nor on another value", async () => {
    const { doc } = await open()
    const copy = lens(doc, (board) => ({ ...board.tasks[0] }))
    const name = lens(doc, (board) => board.name as never)

    for (const made of [copy, name]) {
      expect(() => made()).toThrow(TypeError)
      expect(() => update(() => draft(made))).toThrow(TypeError)
      expect(() => check(() => draft(made))).toThrow(TypeError)
    }
    expect(doc.getState().tasks[0].title).toBe("bread")
    // the state itself is one
    expect(lens(doc, (board) => board)()).toBe(doc.getState())
  })

  it("is made from a document or a lens, and from nothing else", async () => {
    const { doc } = await open()
    const openCount = computed(doc, (board) => board.tasks.length)
    expect(() => lens(openCount as never, (value) => value)).toThrow(TypeError)
  })
})

describe("update", () => {
  it("edits what a lens is on, as a transaction of its document", async () => {
    const { doc, load } = await open()
    const other = await load()
    const task = lens(doc, (board) => board.tasks.find((item) => item.id === "b"))

    const tx = update(() => {
      const found = draft(task)
      found.title = "oat milk"
      found.done = true
    })
    expect(tx).not.toBe(null)
    expect(doc.getState().tasks[1]).toMatchObject({ id: "b", title: "oat milk", done: true })
    expect(doc.getState().tasks[0].title).toBe("bread")

    await doc.whenSynced()
    await other.whenSynced()
    await expect.poll(() => other.getState().tasks[1].title).toBe("oat milk")
  })

  it("is no transaction when the recipe changes nothing, or asks for no draft", async () => {
    const { doc } = await open()
    const task = lens(doc, (board) => board.tasks[0])
    let changes = 0
    doc.subscribe(() => changes++)
    expect(update(() => {})).toBe(null)
    expect(update(() => void draft(task))).toBe(null)
    expect(update(() => void (draft(doc).name = "home"))).toBe(null)
    expect(changes).toBe(0)
  })

  it("edits the document and several lenses on it as one transaction", async () => {
    const { doc, load } = await open()
    const other = await load()
    const first = lens(doc, (board) => board.tasks.find((item) => item.id === "a"))
    const second = lens(doc, (board) => board.tasks.find((item) => item.id === "b"))
    let changes = 0
    doc.subscribe(() => changes++)

    const tx = update(() => {
      const [board, a, b] = draft([doc, first, second])
      board.name = "office"
      const title = a.title
      a.title = b.title
      b.title = title
      a.owner.name = board.name
    })
    expect(tx).not.toBe(null)
    expect(changes).toBe(1)
    expect(doc.getState()).toMatchObject({
      name: "office",
      tasks: [
        { id: "a", title: "milk", owner: { name: "office" } },
        { id: "b", title: "bread" },
      ],
    })
    await doc.whenSynced()
    await other.whenSynced()
    await expect
      .poll(() => other.getState().tasks.map((item) => item.title))
      .toEqual(["milk", "bread"])
  })

  it("gives the same draft for the same object, however it is asked for", async () => {
    const { doc } = await open()
    const one = lens(doc, (board) => board.byId.x)
    const same = lens(doc, (board) => Object.values(board.byId)[0])
    update(() => {
      const [a, b] = draft([one, same])
      expect(a).toBe(b)
      expect(draft(doc).byId.x).toBe(a)
      a.done = true
      b.title = "six eggs"
    })
    expect(doc.getState().byId.x).toMatchObject({ done: true, title: "six eggs" })
  })

  it("finds what a lens is on in the draft as the recipe has left it", async () => {
    const { doc } = await open()
    const added = lens(doc, (board) => board.byId.y)
    const first = lens(doc, (board) => board.tasks[0])
    expect(added()).toBe(undefined)

    update(() => {
      const board = draft(doc)
      board.byId.y = { id: "y", title: "tea", done: false, owner: { name: "Bob" } }
      // made by this recipe
      draft(added).done = true
      // and moved by it: the first one is another one now
      draft(first).title = "rye bread"
      board.tasks.reverse()
      draft(first).title = "oat milk"
      // while the lens and the document give what there was before the recipe
      expect(added()).toBe(undefined)
      expect(first()?.title).toBe("bread")
      expect(doc.getState().byId.y).toBe(undefined)
    })
    expect(doc.getState().byId.y.done).toBe(true)
    expect(doc.getState().tasks.map((item) => item.title)).toEqual(["oat milk", "rye bread"])
  })

  it("throws an error of the library for a lens that is on nothing, and applies nothing", async () => {
    const { doc } = await open()
    const task = lens(doc, (board) => board.tasks.find((item) => item.id === "b"))
    const owner = lens(task, (found) => found?.owner)
    const finish = () => {
      draft(doc).name = "office"
      draft(task).done = true
    }
    expect(check(finish)).toBe(null)

    update(() => {
      draft(doc).tasks.pop()
    })
    expect(task()).toBe(undefined)
    expect(owner()).toBe(undefined)
    const before = doc.getState()
    for (const recipe of [finish, () => draft(owner)]) {
      let thrown: unknown
      try {
        update(recipe)
      } catch (error) {
        thrown = error
      }
      expect(isStateSyncLogError(thrown, "opError")).toBe(true)
      expect(isStateSyncLogError(check(recipe), "opError")).toBe(true)
    }
    expect(doc.getState()).toBe(before)
  })

  it("edits one document: a draft of another one is refused", async () => {
    const { doc } = await open()
    const { doc: another } = await open()
    const there = lens(another, (board) => board.tasks[0])
    expect(() =>
      update(() => {
        draft(doc).name = "office"
        draft(there).done = true
      })
    ).toThrow(TypeError)
    expect(() => check(() => draft([doc, another]))).toThrow(TypeError)
    expect(doc.getState().name).toBe("home")
    expect(another.getState().tasks[0].done).toBe(false)
  })

  it("has drafts only inside a recipe", async () => {
    const { doc } = await open()
    const task = lens(doc, (board) => board.tasks[0])
    expect(() => draft(doc)).toThrow(TypeError)
    expect(() => draft(task)).toThrow(TypeError)
    let kept: { name: string } | undefined
    update(() => {
      kept = draft(doc)
      kept.name = "office"
    })
    // the one of a recipe that is over is no good
    expect(() => {
      ;(kept as { name: string }).name = "late"
    }).toThrow()
    expect(() => draft(doc)).toThrow(TypeError)
    expect(doc.getState().name).toBe("office")
  })

  it("throws what the recipe throws, and what the rules say, applying nothing", async () => {
    const { doc } = await open()
    const before = doc.getState()
    expect(() =>
      update(() => {
        draft(doc).name = "office"
        throw new Error("changed my mind")
      })
    ).toThrow("changed my mind")
    expect(() => update(() => void (draft(doc).tasks[0].title = ""))).toThrow(
      "a task needs a title"
    )
    expect(doc.getState()).toBe(before)
    // and the recipe that threw is not left as the one that is running
    expect(() => draft(doc)).toThrow(TypeError)
  })
})

describe("check", () => {
  it("says whether an edit would go through, and changes nothing", async () => {
    const { doc } = await open()
    const task = lens(doc, (board) => board.tasks[0])
    const before = doc.getState()

    expect(check(() => void (draft(task).title = "rye"))).toBe(null)
    expect(check(() => {})).toBe(null)
    expect(
      isStateSyncLogError(
        check(() => void (draft(task).title = "")),
        "validation"
      )
    ).toBe(true)
    expect(doc.getState()).toBe(before)
    expect(() => check(() => void (draft(task).title = "rye")) ?? draft(doc)).toThrow(TypeError)
  })

  it("throws what is not an error of the library", async () => {
    const { doc } = await open()
    expect(() =>
      check(() => {
        draft(doc).name = "office"
        throw new Error("a bug")
      })
    ).toThrow("a bug")
  })

  it("makes a computed value that asks depend on all of the state of the document", async () => {
    const { doc } = await open()
    const second = lens(doc, (board) => board.tasks[1])
    let runs = 0
    const canFinish = computed(doc, (board) => {
      runs++
      return board.name.length > 0 && check(() => void (draft(second).done = true)) === null
    })
    expect(canFinish()).toBe(true)
    update(() => {
      draft(doc).tasks[0].title = "rye bread"
    })
    expect(canFinish()).toBe(true)
    update(() => {
      draft(doc).tasks.pop()
    })
    // nothing there any more: asked again, though the name is the same
    expect(canFinish()).toBe(false)
    expect(runs).toBe(3)
  })
})
