import { describe, expect, it } from "vitest"
import { StateSyncLogDoc, StateSyncLogStore } from "../../src/index"
import { appendArgs, backupOf, handTx, restoreBackup } from "../utils"

describe("the cache key after a version is required", () => {
  const makeStore = () => new StateSyncLogStore({ now: () => 1000 })

  // docs/07-server.md: keep the result by lastIndex, headVersion and requiredVersion of
  // readCommittedState(): while the three are the same, so is the result
  it("the cache key of the server guide changes when what a reader gets changes", async () => {
    const store = makeStore()
    const doc = await store.createDoc({ initialState: { n: 0 } })
    const key = async () => {
      const { lastIndex, headVersion, requiredVersion } = await doc.readCommittedState()
      return [lastIndex, headVersion, requiredVersion]
    }
    const read = async () => StateSyncLogDoc.readState({ snapshot: await doc.readSnapshot() })
    const before = await key()
    expect(await read()).toEqual({ n: 0 })
    await doc.setRequiredVersion(2)
    const sameKey = JSON.stringify(await key()) === JSON.stringify(before)
    const sameResult = await read().then(
      (state) => JSON.stringify(state) === JSON.stringify({ n: 0 }),
      () => false
    )
    // same key must mean same result
    expect(sameKey ? sameResult : true).toBe(true)
    store.dispose()
  })
})

describe("the cache key after a restore", () => {
  const edit = (n: number) =>
    handTx({
      client: `writer-${n}`,
      seq: 1,
      ver: 1,
      ops: [{ kind: "set", path: [], key: "n", value: n }],
    })

  // docs/07-server.md: keep the result by generation, lastIndex, headVersion and requiredVersion of
  // readCommittedState(): while the four are the same, so is the result
  it("the cache key of the server guide changes when a restored store holds other entries", async () => {
    const store = new StateSyncLogStore({ now: () => 1000 })
    const doc = await store.createDoc({ initialState: { n: 0 } })
    const key = async () => {
      const { generation, lastIndex, headVersion, requiredVersion } = await doc.readCommittedState()
      return JSON.stringify([generation, lastIndex, headVersion, requiredVersion])
    }
    const read = async () => StateSyncLogDoc.readState({ snapshot: await doc.readSnapshot() })
    const backup = backupOf(store)
    await doc.createConnection().append(await appendArgs(store, [edit(1)]))
    const before = await key()
    expect(await read()).toEqual({ n: 1 })

    await restoreBackup(store, backup)
    await doc.createConnection().append(await appendArgs(store, [edit(2)]))
    const sameKey = (await key()) === before
    const state = await read()
    // same key must mean same result
    expect(sameKey ? state : { n: 1 }).toEqual({ n: 1 })
    store.dispose()
  })
})
