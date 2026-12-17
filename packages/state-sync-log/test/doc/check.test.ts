import { describe, expect, it } from "vitest"
import {
  applyOps,
  check,
  draft,
  failValidation,
  type StateSyncLogApplyTx,
  type StateSyncLogStop,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { loadDoc, recordStops, settle } from "../utils"

type Todos = { todos: string[] }

const atMostTwo = (state: Todos) => {
  if (state.todos.length > 2) failValidation("at most 2 todos")
}

async function setup(options: Partial<Parameters<typeof loadDoc<Todos>>[0]> = {}) {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Todos>({ initialState: { todos: ["a", "b"] } })
  const stops: StateSyncLogStop[] = []
  const doc = await loadDoc<Todos>({
    connection: storeDoc.createConnection(),
    whileLoading: (doc) => recordStops(doc, stops),
    ...(options.applyTx === undefined ? { validate: atMostTwo } : null),
    ...options,
  } as Parameters<typeof loadDoc<Todos>>[0])
  return { storeDoc, doc, stops }
}

describe("doc.check", () => {
  it("gives what update would throw, and null for an edit that would go through", async () => {
    const { doc } = await setup()
    const rejection = check(() => {
      draft(doc).todos.push("c")
    })
    expect(rejection?.code).toBe("validation")
    expect(rejection?.message).toBe("at most 2 todos")
    expect(
      check(() => {
        draft(doc).todos[0] = "renamed"
      })
    ).toBeNull()
    // and of a recipe that changes nothing
    expect(check(() => {})).toBeNull()
  })

  it("changes nothing and sends nothing", async () => {
    const { doc, storeDoc } = await setup()
    const before = doc.getState()
    let notified = 0
    doc.subscribe(() => notified++)
    check(() => {
      draft(doc).todos[0] = "renamed"
    })
    check(() => {
      draft(doc).todos.push("c")
    })
    await settle()
    expect(doc.getState()).toBe(before)
    expect(notified).toBe(0)
    expect(doc.getStatus().pendingTxs).toBe(0)
    // the edit can still be made, and is the first tx of this client
    update(() => {
      draft(doc).todos[0] = "renamed"
    })
    await doc.whenSynced()
    const other = await loadDoc<Todos>({
      connection: storeDoc.createConnection(),
    })
    expect(other.getState()).toStrictEqual({ todos: ["renamed", "b"] })
  })

  it("takes ops, as emit does", async () => {
    const { doc } = await setup()
    expect(doc.check([{ kind: "set", path: ["todos"], key: 0, value: "x" }])).toBeNull()
    expect(
      doc.check([{ kind: "splice", path: ["todos"], index: 0, deleteCount: 0, inserts: ["c"] }])
        ?.code
    ).toBe("validation")
    expect(doc.check([{ kind: "set", path: ["nowhere", 3], key: "x", value: 1 }])?.code).toBe(
      "opError"
    )
  })

  it("gives the other reasons an edit is refused for", async () => {
    const readOnly = await setup({ readOnly: true })
    const edit = (draft: Todos) => {
      draft.todos[0] = "x"
    }
    expect(check(() => edit(draft(readOnly.doc)))?.code).toBe("readOnly")

    const { doc } = await setup()
    expect(
      check(() => {
        draft(doc).todos[0] = Number.NaN as unknown as string
      })?.code
    ).toBe("invalidValue")
    doc.dispose()
    expect(check(() => edit(draft(doc)))?.code).toBe("stopped")
  })

  it("follows the state: the same edit is checked against what the document has now", async () => {
    const { doc } = await setup()
    const add = (draft: Todos) => {
      draft.todos.push("c")
    }
    const answers: boolean[] = []
    doc.subscribe(() => answers.push(check(() => add(draft(doc))) === null))
    update(() => {
      draft(doc).todos.pop()
    })
    update(() => add(draft(doc)))
    expect(answers).toEqual([true, false])
  })

  it("asks every time: what a recipe takes from outside may be another thing", async () => {
    const { doc } = await setup()
    let count = 1
    const add = (draft: Todos) => {
      for (let i = 0; i < count; i++) draft.todos.push("c")
    }
    expect(check(() => add(draft(doc)))?.code).toBe("validation")
    count = 0
    expect(check(() => add(draft(doc)))).toBeNull()
  })

  it("runs the rules only for what the edit touches", async () => {
    let runs = 0
    const { doc } = await setup({
      validate: (state) => {
        runs++
        atMostTwo(state)
      },
    })
    const rename = (draft: Todos) => {
      draft.todos[0] = "renamed"
    }
    // asked many times, each time as a new edit: the rules read the length, which no rename touches
    for (let i = 0; i < 50; i++) expect(check(() => rename(draft(doc)))).toBeNull()
    expect(runs).toBe(1)
    update(() => rename(draft(doc)))
    expect(runs).toBe(1)
    expect(doc.getState().todos).toEqual(["renamed", "b"])
    // and they run when it does
    expect(check(() => void draft(doc).todos.push("c"))?.code).toBe("validation")
    expect(runs).toBe(2)
  })

  it("throws what is not a decision: an error of the recipe, a bug in the rules", async () => {
    const { doc, stops } = await setup({
      validate: (state) => {
        if (state.todos.includes("bug")) throw new TypeError("a bug in the rules")
      },
    })
    expect(() =>
      check(() => {
        throw new RangeError("of the recipe")
      })
    ).toThrow(RangeError)
    expect(() =>
      check(() => {
        draft(doc).todos.push("bug")
      })
    ).toThrow("a bug in the rules")
    expect(stops).toEqual([])
    expect(doc.getStatus().stopped).toBeNull()
  })

  it("leaves a mirror as it was, inside one batch", async () => {
    let mirror: Todos | null = null
    const calls: string[] = []
    const applyTx: StateSyncLogApplyTx<Todos> = {
      reset(state) {
        mirror = state
      },
      batch(run) {
        calls.push("batch")
        run()
      },
      apply(ops, { candidate }) {
        calls.push("apply")
        const next = applyOps(mirror!, ops)
        expect(next).toStrictEqual(candidate)
        atMostTwo(next)
        mirror = next
      },
      revert(inverseOps, { previous }) {
        calls.push("revert")
        mirror = applyOps(mirror!, inverseOps)
        expect(mirror).toStrictEqual(previous)
      },
    }
    const { doc } = await setup({ applyTx })
    calls.length = 0
    expect(
      check(() => {
        draft(doc).todos[0] = "renamed"
      })
    ).toBeNull()
    expect(calls).toEqual(["batch", "apply", "revert"])
    expect(mirror).toStrictEqual(doc.getState())

    calls.length = 0
    expect(
      check(() => {
        draft(doc).todos.push("c")
      })?.message
    ).toBe("at most 2 todos")
    expect(calls).toEqual(["batch", "apply"])
    expect(mirror).toStrictEqual(doc.getState())
  })
})
