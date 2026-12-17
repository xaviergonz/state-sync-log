import { expect, it } from "vitest"
import { type StateSyncLogConnection, StateSyncLogDoc } from "../../src/index"
import { createTestStore } from "../utils"

type State = { n: number }

it("emitting with a full outbox behind does not count the outbox again each time", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const inner = storeDoc.createConnection()
  let appends = 0
  const connection: StateSyncLogConnection = {
    ...inner,
    // the first batch never gets an answer: the rest waits behind it
    append: () => {
      appends++
      return new Promise(() => {})
    },
  }
  const doc = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: false,
    maxOutboxBytes: 100_000_000,
  })
  const count = 30_000
  const started = performance.now()
  for (let i = 1; i <= count; i++) {
    doc.emit([{ kind: "set", path: [], key: "n", value: i }])
  }
  const elapsed = performance.now() - started
  expect(doc.getStatus().pendingTxs).toBe(count)
  expect(appends).toBe(1)
  // 450 million additions before
  expect(elapsed).toBeLessThan(600)
  doc.dispose()
})
