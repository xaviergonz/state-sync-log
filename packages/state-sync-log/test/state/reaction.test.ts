import { describe, expect, it } from "vitest"
import {
  computed,
  draft,
  reaction,
  StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"

type Task = { id: string; title: string; done: boolean }
type Board = { name: string; tasks: Task[] }

async function open() {
  const store = new StateSyncLogStore()
  const create = () =>
    store.createDoc<Board>({
      initialState: {
        name: "home",
        tasks: [
          { id: "a", title: "bread", done: false },
          { id: "b", title: "milk", done: false },
        ],
      },
    })
  const storeDoc = await create()
  const load = (from = storeDoc) =>
    StateSyncLogDoc.load<Board>({ connection: from.createConnection() })
  return { doc: await load(), load, other: await load(await create()) }
}

describe("reaction", () => {
  it("calls the effect when the selected value is another one, with the one before", async () => {
    const { doc } = await open()
    let runs = 0
    const heard: [number, number | undefined][] = []
    const stop = reaction(
      doc,
      (board) => {
        runs++
        return board.tasks.filter((task) => !task.done).length
      },
      (left, previous) => heard.push([left, previous])
    )
    expect(heard).toEqual([])

    update(() => {
      const root = draft(doc)
      root.name = "office"
      root.tasks[0].title = "rye bread"
    })
    // nothing it read changed: it did not even run
    expect(runs).toBe(1)
    expect(heard).toEqual([])

    update(() => {
      draft(doc).tasks[0].done = true
    })
    expect(heard).toEqual([[1, 2]])

    update(() => {
      const root = draft(doc)
      root.tasks[0].done = false
      root.tasks[1].done = true
    })
    // it ran, and the value is the same one
    expect(runs).toBe(3)
    expect(heard).toEqual([[1, 2]])

    stop()
    update(() => {
      draft(doc).tasks[0].done = true
    })
    expect(heard).toEqual([[1, 2]])
  })

  it("reacts to what other clients change", async () => {
    const { doc, load } = await open()
    const client = await load()
    const titles: string[] = []
    reaction(
      doc,
      (board) => board.tasks[0].title,
      (title) => titles.push(title)
    )
    update(() => {
      draft(client).tasks[1].title = "oat milk"
    })
    update(() => {
      draft(client).tasks[0].title = "rye bread"
    })
    await client.whenSynced()
    await doc.whenSynced()
    await expect.poll(() => titles).toEqual(["rye bread"])
  })

  it("reacts to every document it is given, for what was read of each", async () => {
    const { doc, other } = await open()
    const heard: string[] = []
    reaction(
      [doc, other],
      (board, another) => `${board.name}/${another.name}`,
      (value) => heard.push(value)
    )

    update(() => {
      draft(other).name = "work"
    })
    expect(heard).toEqual(["home/work"])
    update(() => {
      draft(other).tasks[0].title = "rye"
    })
    update(() => {
      draft(doc).tasks[0].title = "rye"
    })
    expect(heard).toEqual(["home/work"])

    update(() => {
      draft(doc).name = "office"
    })
    expect(heard).toEqual(["home/work", "office/work"])
  })

  it("listens to the documents of the computed values of its last run", async () => {
    const { doc, other } = await open()
    const otherName = computed(other, (board) => board.name)
    const heard: string[] = []
    reaction(
      doc,
      ({ name }) => (name === "home" ? `${name}/${otherName()}` : name),
      (value) => heard.push(value)
    )

    update(() => {
      draft(other).name = "work"
    })
    expect(heard).toEqual(["home/work"])

    update(() => {
      draft(doc).name = "office"
    })
    // the other one is not used any more
    update(() => {
      draft(other).name = "elsewhere"
    })
    expect(heard).toEqual(["home/work", "office"])

    update(() => {
      draft(doc).name = "home"
    })
    update(() => {
      draft(other).name = "there"
    })
    expect(heard).toEqual(["home/work", "office", "home/elsewhere", "home/there"])
  })

  it("follows what a computed value that threw had read, until it gives a value", async () => {
    const { doc, other } = await open()
    const titles = computed(other, (board) => board.tasks.map((task) => task.title))
    const name = computed(doc, (board) => {
      if (!titles().includes(board.name)) {
        throw new Error("no task of that name")
      }
      return board.name
    })
    const heard: string[] = []
    reaction(
      doc,
      () => {
        try {
          return name()
        } catch {
          return "none"
        }
      },
      (value) => heard.push(value)
    )

    // only the other document changes: what the computed value read before it threw
    update(() => {
      draft(other).tasks.push({ id: "c", title: "home", done: false })
    })
    expect(heard).toEqual(["home"])

    update(() => {
      draft(other).tasks[2].title = "house"
    })
    expect(heard).toEqual(["home", "none"])
  })

  it("follows what its `select` read in a run that threw", async () => {
    const { doc, other } = await open()
    const otherName = computed(other, (board) => board.name)
    const heard: string[] = []
    reaction(
      doc,
      ({ name }) => {
        if (name === "home") {
          return name
        }
        if (otherName() === "home") {
          throw new Error("not yet")
        }
        return `${name}/${otherName()}`
      },
      (value) => heard.push(value)
    )

    // the error does not go unnoticed: it surfaces as uncaught
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown) => uncaught.push(error)
    process.on("uncaughtException", onUncaught)
    // from here on it depends on the other document too, which it did not read before
    update(() => {
      draft(doc).name = "office"
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    process.off("uncaughtException", onUncaught)
    expect(uncaught).toEqual([new Error("not yet")])
    expect(heard).toEqual([])

    update(() => {
      draft(other).name = "work"
    })
    expect(heard).toEqual(["office/work"])
  })

  it("reacts to what it reads of a computed value, through the document of that one", async () => {
    const { doc } = await open()
    const task = computed(doc, (board) => board.tasks.find((item) => item.id === "b"))
    let runs = 0
    const heard: (boolean | undefined)[] = []
    const stop = reaction(
      task,
      (found) => {
        runs++
        return found?.done
      },
      (done) => heard.push(done)
    )
    update(() => {
      const root = draft(doc)
      root.tasks[0].done = true
      root.tasks[1].title = "oat milk"
    })
    expect(runs).toBe(1)
    update(() => {
      draft(doc).tasks[1].done = true
    })
    expect(heard).toEqual([true])
    stop()
    update(() => {
      draft(doc).tasks[1].done = false
    })
    expect(heard).toEqual([true])
  })

  it("takes two values for the same one when `equals` says so", async () => {
    const { doc } = await open()
    const heard: string[][] = []
    const select = (board: Board) => board.tasks.filter((task) => !task.done).map((task) => task.id)
    const sameItems = (a: string[], b: string[]) =>
      a.length === b.length && a.every((id, i) => id === b[i])
    reaction(doc, select, (ids) => heard.push(ids), { equals: sameItems })
    const plain: string[][] = []
    reaction(doc, select, (ids) => plain.push(ids))

    update(() => {
      draft(doc).tasks.push({ id: "c", title: "eggs", done: true })
    })
    // the list was made again, with the same ids
    expect(heard).toEqual([])
    expect(plain).toEqual([["a", "b"]])

    update(() => {
      draft(doc).tasks[0].done = true
    })
    expect(heard).toEqual([["b"]])
  })

  it("calls the effect at once when told to, and stops if that call throws", async () => {
    const { doc } = await open()
    const heard: [string, string | undefined][] = []
    reaction(
      doc,
      (board) => board.name,
      (name, previous) => heard.push([name, previous]),
      { fireImmediately: true }
    )
    expect(heard).toEqual([["home", undefined]])

    let calls = 0
    expect(() =>
      reaction(
        doc,
        (board) => board.name,
        () => {
          calls++
          throw new Error("no")
        },
        { fireImmediately: true }
      )
    ).toThrow("no")
    update(() => {
      draft(doc).name = "office"
    })
    expect(calls).toBe(1)
    expect(heard).toEqual([
      ["home", undefined],
      ["office", "home"],
    ])
  })

  it("runs a reaction that uses a computed value only when that value is another one", async () => {
    const { doc } = await open()
    const runs = { open: 0, reaction: 0 }
    const openCount = computed(doc, (board) => {
      runs.open++
      return board.tasks.filter((task) => !task.done).length
    })
    const heard: number[] = []
    reaction(
      () => {
        runs.reaction++
        return openCount() * 10
      },
      (value) => heard.push(value)
    )
    expect(runs).toEqual({ open: 1, reaction: 1 })

    // as many open as before
    update(() => {
      const root = draft(doc)
      root.tasks[0].done = true
      root.tasks.push({ id: "c", title: "eggs", done: false })
    })
    expect(runs).toEqual({ open: 2, reaction: 1 })
    expect(heard).toEqual([])

    update(() => {
      draft(doc).tasks[1].done = true
    })
    expect(runs).toEqual({ open: 3, reaction: 2 })
    expect(heard).toEqual([10])
  })

  it("with no sources, takes its options after the effect", async () => {
    const { doc } = await open()
    const titles = computed(doc, (board) => board.tasks.map((task) => task.title))
    const heard: string[][] = []
    const stop = reaction(
      () => titles().filter((title) => title !== "milk"),
      (value) => heard.push(value),
      { fireImmediately: true, equals: (a, b) => a.join() === b.join() }
    )
    expect(heard).toEqual([["bread"]])

    // another list, with the same titles
    update(() => {
      draft(doc).tasks[1].title = "oat milk"
    })
    expect(heard).toEqual([["bread"], ["bread", "oat milk"]])
    update(() => {
      draft(doc).tasks.push({ id: "c", title: "milk", done: false })
    })
    expect(heard).toHaveLength(2)
    stop()
  })
})
