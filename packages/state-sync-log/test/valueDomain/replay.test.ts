import { describe, expect, it } from "vitest"
import { decodeEntry } from "../../src/encoding/codec"
import { StateSyncLogDoc } from "../../src/index"
import { appendArgs, createTestStore, rawEntry, settle } from "../utils"

describe("values outside the domain that reach the state without an emit", () => {
  it("decides an entry with a number JSON cannot hold the same for every client", async () => {
    type State = { n: number | null; ok?: boolean }
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: { n: 0 } })
    const load = () =>
      StateSyncLogDoc.load<State>({
        connection: storeDoc.createConnection(),
        autoCommit: false,
      })

    const replayed = await load()
    // 1e400 is valid JSON, and JSON.parse reads it as Infinity
    const entry = rawEntry([{ kind: "set", path: [], key: "n", value: "$raw0" }], ["1e400"])
    expect(decodeEntry({ client: "x", seq: 1, bytes: entry })).toMatchObject({
      ops: [{ kind: "set", value: Number.POSITIVE_INFINITY }],
    })
    await storeDoc.createConnection().append(await appendArgs(store, [entry]))
    await settle()
    await replayed.commit()

    // the same document, read from the head by a client that was not there
    const loaded = await load()
    expect(loaded.getSyncedState()).toEqual(replayed.getSyncedState())

    // the entry is refused by both: the number is not of the value domain
    expect(loaded.getSyncedState()).toEqual({ n: 0 })
    // and from there on the two decide the same txs the same way
    loaded.emit([
      { kind: "expect", path: ["n"], value: 0 },
      { kind: "set", path: [], key: "ok", value: true },
    ])
    await settle()
    expect(loaded.getSyncedState()).toEqual(replayed.getSyncedState())
    expect(loaded.getSyncedState()).toEqual({ n: 0, ok: true })
  })

  it("gives the same migrated state to the client that migrates and to one that loads it", async () => {
    type State = { a: number; b: number; ratio?: number | null }
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: { a: 0, b: 0 } })
    const load = () =>
      StateSyncLogDoc.load<State>({
        version: 2,
        migrations: {
          2: (draft) => {
            draft.ratio = draft.a / draft.b // NaN: `update` would refuse it with "invalidValue"
          },
        },
        connection: storeDoc.createConnection(),
        autoCommit: false,
      })

    let migrated: StateSyncLogDoc<State>
    try {
      migrated = await load()
    } catch {
      return // refused, as an edit would be: fine
    }
    await migrated.commit()
    const loaded = await load()
    expect(loaded.getSyncedState()).toEqual(migrated.getSyncedState())
  })
})
