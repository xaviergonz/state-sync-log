import { describe, expect, it } from "vitest"
import { StateSyncLogDoc, type StateSyncLogJSONValue } from "../../src/index"
import { appendArgs, createTestStore, rawEntry, settle } from "../utils"

/** Objects and arrays nested `depth` deep, around a number. */
function nested(depth: number): StateSyncLogJSONValue {
  let value: StateSyncLogJSONValue = 1
  for (let i = 0; i < depth; i++) value = i % 2 ? [value] : { a: value }
  return value
}

describe("the nesting depth of a document", () => {
  it("is limited, and what is within the limit commits and loads from the head", async () => {
    type State = { deep?: StateSyncLogJSONValue }
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const load = () =>
      StateSyncLogDoc.load<State>({
        connection: storeDoc.createConnection(),
        autoCommit: false,
      })
    const set = (value: StateSyncLogJSONValue) => [
      { kind: "set" as const, path: [], key: "deep", value },
    ]

    const doc = await load()
    // the root is level 1: a value in it may nest 1023 more
    expect(() => doc.emit(set(nested(3000)))).toThrow(
      expect.objectContaining({ code: "invalidValue" })
    )
    expect(() => doc.emit(set(nested(1024)))).toThrow(
      expect.objectContaining({ code: "invalidValue" })
    )
    expect(doc.getStatus()).toMatchObject({ stopped: null, pendingTxs: 0 })

    doc.emit(set(nested(1023)))
    await doc.whenSynced()
    // one level more, added inside what is already there
    const path: (string | number)[] = ["deep"]
    for (let i = 1022; i > 0; i--) path.push(i % 2 ? 0 : "a")
    expect(() => doc.emit([{ kind: "set", path, key: "a", value: {} }])).toThrow()
    expect(() => doc.emit([{ kind: "set", path, key: "b", value: 2 }])).not.toThrow()
    await doc.whenSynced()

    await doc.commit()
    await settle()
    expect(doc.getStatus().connection).toBe("live")
    expect((await storeDoc.readCommittedState()).uncommittedEntries).toBe(0)
    expect((await load()).getSyncedState()).toEqual(doc.getSyncedState())
    await expect(store.createDoc({ initialState: { deep: nested(1024) } })).rejects.toMatchObject({
      code: "invalidValue",
    })
  })

  it("refuses, in every client alike, an entry of the log that nests deeper", async () => {
    type State = { deep?: StateSyncLogJSONValue; ok?: boolean; n?: number }
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const doc = await StateSyncLogDoc.load<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
    // written by a program that is not this library, with a value emit would have refused
    const bytes = rawEntry([
      { kind: "set", path: [], key: "ok", value: true },
      { kind: "set", path: [], key: "deep", value: nested(1024) },
    ])
    await storeDoc.createConnection().append(await appendArgs(store, [bytes]))
    // and one that is fine, after it
    await storeDoc
      .createConnection()
      .append(await appendArgs(store, [rawEntry([{ kind: "set", path: [], key: "n", value: 1 }])]))
    await settle()
    expect(doc.getStatus().stopped).toBe(null)
    // refused whole, and the client goes on
    expect(doc.getSyncedState()).toEqual({ n: 1 })
    await doc.commit()
    const loaded = await StateSyncLogDoc.load<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
    expect(loaded.getSyncedState()).toEqual({ n: 1 })
  })
})
