import { expect, it } from "vitest"
import type { StateSyncLogConnection, StateSyncLogPush } from "../../src/contracts/connection"
import {
  draft,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
  update,
} from "../../src/index"

it("whenDecided of an edit pending when the document is deleted resolves as the docs say", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: { n: 0 } })
  const raw = storeDoc.createConnection()
  let online = true
  const listeners = new Set<(p: StateSyncLogPush) => void>()
  const conn: StateSyncLogConnection = {
    ...raw,
    append: (e) => (online ? raw.append(e) : Promise.reject(new StateSyncLogError("unavailable"))),
    subscribe: (l) => {
      listeners.add(l)
      return raw.subscribe(l)
    },
  }
  const doc = await StateSyncLogDoc.load<{ n: number }>({
    connection: conn,
    autoCommit: false,
  })
  try {
    online = false
    for (const l of listeners) l({ kind: "disconnected" })
    const tx = update(() => {
      draft(doc).n = 1
    })!
    await storeDoc.delete()

    // docs/05-life-of-an-edit.md and docs/06-offline-and-commits.md
    expect(await tx.whenDecided()).toEqual({ kind: "rejected", reason: "discarded" })
  } finally {
    doc.dispose()
    store.dispose()
  }
})
