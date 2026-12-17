import { expect, it } from "vitest"
import { draft, failValidation, StateSyncLogDoc, StateSyncLogStore, update } from "../../src/index"
import { appendArgs, handTx } from "../utils"

it("a validator that reads a key named as a method of Object runs again when that key is written", async () => {
  type State = { map: Record<string, string>; n: number }
  const makeValidate = () => (state: State) => {
    if (state.n < 0) failValidation("neg")
    if (state.map.ok === "bad") failValidation("bad ok")
    if (state.map["toString"] === "forbidden") failValidation("forbidden toString")
  }

  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { map: {}, n: 0 } })
  const a = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    validate: makeValidate(),
    autoCommit: false,
  })
  update(() => {
    draft(a).n = 1
  })
  await a.whenSynced()
  await a.commit()

  const b = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    validate: makeValidate(),
    autoCommit: false,
  })
  try {
    await storeDoc.createConnection().append(
      await appendArgs(store, [
        handTx({
          client: "ext",
          seq: 1,
          ops: [{ kind: "set", path: ["map"], key: "toString", value: "forbidden" }],
          ver: 1,
        }),
      ])
    )
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r))
    await a.whenSynced()
    await b.whenSynced()

    expect(b.getSyncedState()).toEqual({ map: {}, n: 1 })
    // the one that had validated before decides as the one that had not
    expect(a.getSyncedState()).toEqual({ map: {}, n: 1 })
  } finally {
    a.dispose()
    b.dispose()
    store.dispose()
  }
})
