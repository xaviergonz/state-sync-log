import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  update,
} from "../../src/index"
import { createTestStore, settle } from "../utils"

it("no more chunks are uploaded for a commit once one of them fails", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<Record<string, string>>({ initialState: {} })
  const inner = storeDoc.createConnection()
  let uploads = 0
  const connection: StateSyncLogConnection = {
    ...inner,
    putBlobs: async (blobs) => {
      if (++uploads === 1) {
        throw new StateSyncLogError("unavailable")
      }
      return inner.putBlobs(blobs)
    },
  }
  const doc = await StateSyncLogDoc.load<Record<string, string>>({
    connection,
    autoCommit: false,
  })
  // a state of many chunks, none of them in the head
  for (let batch = 0; batch < 20; batch++) {
    update(() => {
      for (let i = 0; i < 200; i++) {
        draft(doc)[`k${batch}-${i}`] = `${batch}-${i}:`.repeat(60)
      }
    })
  }
  await doc.whenSynced()
  // the one that does not wait for the connection to come back to try again
  await doc.commit({ force: true }).catch(() => {})
  await settle()
  // the batches go one after the other: the first one failed, and no other was sent
  expect(uploads).toBe(1)
  doc.dispose()
})
