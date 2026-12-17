import { describe, expect, it } from "vitest"
import { draft, failValidation, StateSyncLogDoc, update } from "../../src/index"
import { appendArgs, createTestStore, handTx, settle } from "../utils"

describe("tracked validator misses Object.hasOwn reads", () => {
  it("detects adding a key checked with Object.hasOwn and keeps clients converged", async () => {
    type State = { a: number; forbidden?: number }
    const makeValidate = () => (state: State) => {
      if (state.a < 0) failValidation("negative")
      if (Object.hasOwn(state, "forbidden")) failValidation("forbidden")
    }

    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { a: 0 } })

    const a = await StateSyncLogDoc.load<State>({
      validate: makeValidate(),
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
    // A validates { a: 1 } and caches reads = { props: { a }, has: null }.
    update(() => {
      draft(a).a = 1
    })
    await a.whenSynced()
    await a.commit()

    // B opens fresh at the committed head { a: 1 } with no cached validation entry yet.
    const b = await StateSyncLogDoc.load<State>({
      validate: makeValidate(),
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })

    try {
      const invalidTx = handTx({
        client: "ext",
        seq: 1,
        ops: [{ kind: "set", path: [], key: "forbidden", value: 1 }],
        ver: 1,
      })
      await storeDoc.createConnection().append(await appendArgs(store, [invalidTx]))
      await settle()

      // B runs validate and rejects; fails on current code because A skips validate and accepts
      // { a: 1, forbidden: 1 }, diverging permanently from B.
      expect(b.getSyncedState()).toEqual({ a: 1 })
      expect(a.getSyncedState()).toEqual({ a: 1 })
    } finally {
      a.dispose()
      b.dispose()
    }
  })

  it("detects deleting a required key checked with Object.hasOwn", async () => {
    type State = { a: number; required?: number }
    const makeValidate = () => (state: State) => {
      if (state.a < 0) failValidation("negative")
      if (!Object.hasOwn(state, "required")) failValidation("missing required")
    }

    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { a: 0, required: 1 } })

    const a = await StateSyncLogDoc.load<State>({
      validate: makeValidate(),
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
    update(() => {
      draft(a).a = 1
    })
    await a.whenSynced()
    await a.commit()

    const b = await StateSyncLogDoc.load<State>({
      validate: makeValidate(),
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })

    try {
      const invalidTx = handTx({
        client: "ext",
        seq: 1,
        ops: [{ kind: "delete", path: [], key: "required" }],
        ver: 1,
      })
      await storeDoc.createConnection().append(await appendArgs(store, [invalidTx]))
      await settle()

      // Fails on current code: A skips validate and accepts { a: 1 } while B keeps { a: 1, required: 1 }.
      expect(b.getSyncedState()).toEqual({ a: 1, required: 1 })
      expect(a.getSyncedState()).toEqual({ a: 1, required: 1 })
    } finally {
      a.dispose()
      b.dispose()
    }
  })
})
