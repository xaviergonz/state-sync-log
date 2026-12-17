import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore } from "../utils"

it("reads the committed state when a commit retires the chunk it is fetching", async () => {
  const { store, clock } = createTestStore()
  const sd = await store.createDoc({ initialState: { n: 0 } })
  const writer = await StateSyncLogDoc.load<{ n: number }>({
    connection: sd.createConnection(),
    autoCommit: false,
  })
  const oldRoot = (await store.storage.getHead(sd.docId))!.root
  const getBlob = store.storage.getBlob.bind(store.storage)
  let raced = false
  store.storage.getBlob = async (docId, key) => {
    if (key === oldRoot && !raced) {
      raced = true
      update(() => {
        draft(writer).n = 1
      })
      await writer.commit()
      clock.now += store.blobGraceMs + 1
      await store.storage.deleteExpiredBlobs(clock.now)
    }
    return getBlob(docId, key)
  }
  try {
    const committed = await sd.readCommittedState<{ n: number }>()
    expect(committed).toMatchObject({ state: { n: 1 }, uncommittedEntries: 0 })
  } finally {
    writer.dispose()
  }
})
