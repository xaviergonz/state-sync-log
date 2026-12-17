import { expect, it } from "vitest"
import { type StateSyncLogConnection, StateSyncLogDoc } from "../../src/index"
import { createTestStore, settle } from "../utils"

type State = { n: number }

it("commits once, on the stride, when the suffix reaches the byte size", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { n: 0 } satisfies State })
  const inner = storeDoc.createConnection()
  const commits: number[] = []
  let appended = 0
  const connection: StateSyncLogConnection = {
    ...inner,
    append: (args) => {
      for (const bytes of args.entries) appended += bytes.length
      return inner.append(args)
    },
    commit: (args) => {
      commits.push(args.through)
      return inner.commit(args)
    },
  }
  // entries of 17 bytes: 1173 after 69 of them, 1190 after 70
  const doc = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: {
      maxEntries: 1_000_000,
      maxBytes: 1180,
      idleMs: 1_000_000,
      turnDelayMs: { min: 0, max: 0 },
    },
  })
  for (let i = 0; i < 70; i++) {
    doc.emit([{ kind: "set", path: [], key: "n", value: 5 }])
    await settle()
    if (i === 68) {
      expect(appended).toBe(1173)
    }
  }
  expect(appended).toBe(1190)
  await settle()
  // 6 small entries are left after the head: far below every trigger
  expect(commits).toEqual([64])
  expect(doc.getStatus().uncommittedEntries).toBe(6)
  doc.dispose()
})
