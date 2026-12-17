import { expect, it } from "vitest"
import { type StateSyncLogDiscardInfo, StateSyncLogDoc } from "../../src/index"
import { createTestStore, flakyConnection, MemoryLocalPersistence, settle } from "../utils"

type State = { n: number }

it("tells the application, and clears the disk, when a deleted document is opened by new code with an outbox", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { n: 0 } satisfies State })
  const persistence = new MemoryLocalPersistence()

  // a session edits offline and closes
  const connection = flakyConnection(storeDoc)
  const first = await StateSyncLogDoc.load<State>({
    connection,
    persistence,
    autoCommit: false,
  })
  connection.setOnline(false)
  first.emit([{ kind: "set", path: [], key: "n", value: 1 }])
  await first.whenPersisted()
  first.dispose()
  await settle()
  expect(persistence.data(storeDoc.docId)?.outboxes.length).toBe(1)

  // the document is deleted, and the application is updated (new rules, same shape)
  await storeDoc.delete()
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const second = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    version: 2,
    persistence,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
  })
  // shown from the local copy, and then found deleted
  await settle()
  expect(second.getStatus().stopped?.reason).toBe("documentDeleted")

  expect({
    reasons: discards.map((info) => info.reason),
    discarded: discards.map((info) => info.transactions.length),
    leftOnDisk: persistence.docs.has(storeDoc.docId),
  }).toEqual({ reasons: ["documentDeleted"], discarded: [1], leftOnDisk: false })
})
