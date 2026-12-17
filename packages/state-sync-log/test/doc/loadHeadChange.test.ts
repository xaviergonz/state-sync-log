import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, headOf } from "../utils"

it("finishes a cold load when the previous head's root expires during the fetch", async () => {
  const { store, clock } = createTestStore()
  const sd = await store.createDoc({ initialState: { n: 0 } })
  const options = { autoCommit: false as const }
  const writer = await StateSyncLogDoc.load<{ n: number }>({
    ...options,
    connection: sd.createConnection(),
  })
  const connection = sd.createConnection()
  const oldRoot = (await headOf(connection)).root
  const fetch = connection.getBlobs
  connection.getBlobs = async (keys) => {
    if (keys.includes(oldRoot)) {
      update(() => {
        draft(writer).n = 1
      })
      await writer.commit()
      clock.now += store.blobGraceMs + 1
      await store.storage.deleteExpiredBlobs(clock.now)
    }
    return fetch(keys)
  }
  try {
    const reader = await StateSyncLogDoc.load({ ...options, connection })
    try {
      expect(reader.getSyncedState()).toEqual({ n: 1 })
    } finally {
      reader.dispose()
    }
  } finally {
    writer.dispose()
  }
})
