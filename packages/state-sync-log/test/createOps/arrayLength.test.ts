import { describe, expect, it } from "vitest"
import {
  applyOps,
  createOps,
  draft,
  StateSyncLogDoc,
  type StateSyncLogOp,
  update,
} from "../../src/index"
import { createTestStore } from "../utils"

type State = { list: number[] }

const base = (): State => ({ list: [1, 2, 3] })

/** The ops of a recipe, and what they give when applied to the state the recipe started from. */
function run(recipe: (draft: State) => void): {
  ops: StateSyncLogOp[]
  nextState: State
  replayed: State
} {
  const state = base()
  const { ops, nextState } = createOps(state, recipe)
  return { ops, nextState, replayed: applyOps(state, ops) }
}

async function open() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: base() })
  const load = () =>
    StateSyncLogDoc.load<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
  return { doc: await load(), load }
}

describe("assigning the length of a list in a recipe", () => {
  it("shorter: a splice that removes the tail", () => {
    const { ops, nextState, replayed } = run((draft) => {
      draft.list.length = 1
      expect(draft.list).toEqual([1])
    })
    expect(ops).toEqual([{ kind: "splice", path: ["list"], index: 1, deleteCount: 2, inserts: [] }])
    expect(nextState).toEqual({ list: [1] })
    expect(replayed).toEqual(nextState)
  })

  it("zero: empties the list", () => {
    const { ops, nextState, replayed } = run((draft) => {
      draft.list.length = 0
      expect(draft.list).toEqual([])
    })
    expect(ops).toEqual([{ kind: "splice", path: ["list"], index: 0, deleteCount: 3, inserts: [] }])
    expect(nextState).toEqual({ list: [] })
    expect(replayed).toEqual(nextState)
  })

  it("equal: does nothing and emits no op", () => {
    const state = base()
    const { ops, nextState } = createOps(state, (draft) => {
      draft.list.length = 3
    })
    expect(ops).toEqual([])
    expect(nextState).toBe(state)
  })

  it("is compared with the length the draft has by then, not the one it started with", () => {
    const grown = run((draft) => {
      draft.list.push(4)
      draft.list.length = 3
    })
    expect(grown.nextState).toEqual({ list: [1, 2, 3] })
    expect(grown.replayed).toEqual(grown.nextState)

    const shrunk = run((draft) => {
      draft.list.pop()
      // equal by now: nothing
      draft.list.length = 2
    })
    expect(shrunk.ops).toHaveLength(1)
    expect(shrunk.nextState).toEqual({ list: [1, 2] })
    expect(shrunk.replayed).toEqual(shrunk.nextState)

    expect(() =>
      run((draft) => {
        draft.list.pop()
        draft.list.length = 3
      })
    ).toThrow("Cannot create sparse array")
  })

  it("longer: throws, as an index past the end does, and changes nothing", () => {
    const state = base()
    let seen: number[] | undefined
    expect(() =>
      createOps(state, (draft) => {
        try {
          draft.list.length = 5
        } finally {
          seen = [...draft.list]
        }
      })
    ).toThrow("Cannot create sparse array")
    expect(seen).toEqual([1, 2, 3])
    expect(state).toEqual(base())
  })

  it.each([
    ["negative", -1],
    ["not an integer", 1.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a string", "1"],
    ["null", null],
    ["undefined", undefined],
  ])("not a valid length (%s): throws and changes nothing", (_name, length) => {
    let seen: number[] | undefined
    let ops: StateSyncLogOp[] | undefined
    expect(() => {
      ops = createOps(base(), (draft) => {
        try {
          ;(draft.list as { length: unknown }).length = length
        } finally {
          seen = [...draft.list]
        }
      }).ops
    }).toThrow("Cannot create sparse array")
    expect(seen).toEqual([1, 2, 3])
    expect(ops).toBeUndefined()
  })

  it("update: a shortened list is kept by the log and read the same by another client", async () => {
    const { doc, load } = await open()
    update(() => {
      draft(doc).list.length = 1
    })
    expect(doc.getState().list).toEqual([1])
    await doc.whenSynced()
    expect(doc.getSyncedState()).toEqual({ list: [1] })
    expect((await load()).getSyncedState()).toEqual({ list: [1] })

    update(() => {
      draft(doc).list.length = 0
    })
    await doc.whenSynced()
    expect(doc.getSyncedState()).toEqual({ list: [] })
  })

  it("update: a longer length throws and leaves the document as it was", async () => {
    const { doc } = await open()
    expect(() =>
      update(() => {
        draft(doc).list.length = 4
      })
    ).toThrow("Cannot create sparse array")
    expect(doc.getState()).toEqual(base())
    expect(doc.getStatus()).toMatchObject({ stopped: null, pendingTxs: 0 })
  })
})
