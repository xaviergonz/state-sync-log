import { expect, it } from "vitest"
import { type StateSyncLogConnection, StateSyncLogDoc, StateSyncLogStore } from "../../src/index"
import { appendArgs, handTx, readLog } from "../utils"

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const makeStore = () => new StateSyncLogStore({ now: () => 1000 })
const load = (connection: StateSyncLogConnection) =>
  StateSyncLogDoc.load<{ n: number }>({ connection, autoCommit: false })
const edit = (n: number) =>
  handTx({
    client: `writer-${n}`,
    seq: 1,
    ver: 1,
    ops: [{ kind: "set", path: [], key: "n", value: n }],
  })

it("a reader learns of an entry whose append failed after writing, even if an older append succeeds later", async () => {
  const store = makeStore()
  const doc = await store.createDoc({ initialState: { n: 0 } })
  const reader = await load(doc.createConnection())
  const append = store.storage.append.bind(store.storage)
  const gate = Promise.withResolvers<void>()
  store.storage.append = async (...args) => {
    const result = await append(...args)
    if (result.kind === "ok" && result.entries[0].index === 1) {
      // written, answered late
      await gate.promise
    } else {
      // written, and the answer is lost
      throw new Error("database reply lost")
    }
    return result
  }

  const first = doc.createConnection().append(await appendArgs(store, [edit(1)]))
  const second = doc.createConnection()
  await expect(second.append(await appendArgs(store, [edit(2)]))).rejects.toThrow(
    "database reply lost"
  )
  gate.resolve()
  await first
  // the author of entry 2 reads again, as a document does when it retries
  expect(await readLog(second, 1, 10)).toMatchObject({ entries: [{ index: 2 }] })
  await tick()

  const fresh = await load(doc.createConnection())
  await Promise.all([reader.whenSynced(), fresh.whenSynced()])
  expect(fresh.getSyncedState().n).toBe(2)
  expect(reader.getSyncedState().n).toBe(2)
  reader.dispose()
  fresh.dispose()
  store.dispose()
})
