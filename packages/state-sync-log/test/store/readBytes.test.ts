import { expect, it } from "vitest"
import { draft, type StateSyncLogConnection, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, settle } from "../utils"

type State = { [key: string]: string }

it("a read is answered with a few megabytes of entries, and the rest is read next", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: {} satisfies State })
  const writer = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  const text = "z".repeat(900_000)
  for (let i = 0; i < 12; i++) {
    update(() => {
      draft(writer)[`k${i}`] = text
    })
  }
  await writer.whenSynced()

  const inner = storeDoc.createConnection()
  const answers: number[] = []
  const connection: StateSyncLogConnection = {
    ...inner,
    sync: async (args) => {
      const result = await inner.sync(args)
      if (result.kind === "ok") {
        answers.push(result.entries.reduce((sum, entry) => sum + entry.bytes.length, 0))
      }
      return result
    },
  }
  const reader = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: false,
  })
  await settle()
  // every entry arrived, though no answer had them all
  expect(Object.keys(reader.getState())).toHaveLength(12)
  expect(Math.max(...answers)).toBeLessThan(5 * 1024 * 1024)
  expect(answers.filter((bytes) => bytes > 0).length).toBeGreaterThan(1)
  reader.dispose()
  writer.dispose()
})
