import { expect, it } from "vitest"
import { decodeDocSnapshot } from "../../src/encoding/docSnapshot"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore } from "../utils"

it("returns a version requirement and log tip that coexisted", async () => {
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: { n: 0 } })
  const writer = await StateSyncLogDoc.load<{ n: number }>({
    connection: sd.createConnection(),
    autoCommit: false,
  })
  const sync = store.storage.sync.bind(store.storage)
  let advanced = false
  store.storage.sync = async (docId, args) => {
    const page = await sync(docId, args)
    // the snapshot's read is the only sync that asks for no version
    if (!advanced && args.version === null && page.log?.entries.length === 0) {
      advanced = true
      update(() => {
        draft(writer).n = 1
      })
      await writer.whenSynced()
      await sd.setRequiredVersion(2)
    }
    return page
  }
  try {
    const { head } = decodeDocSnapshot(await sd.readSnapshot())
    // The store visited (1,0), (1,1), (2,1), in that order.
    expect([
      [1, 0],
      [1, 1],
      [2, 1],
    ]).toContainEqual([head.requiredVersion, head.lastIndex])
  } finally {
    writer.dispose()
  }
})
