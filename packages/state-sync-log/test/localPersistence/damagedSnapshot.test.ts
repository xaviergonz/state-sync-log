import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, flakyConnection, MemoryLocalPersistence } from "../utils"

it("recovers a damaged head and sends the separately stored outbox", async () => {
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: { title: "" } })
  const persistence = new MemoryLocalPersistence()
  const connection = flakyConnection(sd)
  const open = () =>
    StateSyncLogDoc.load<{ title: string }>({
      connection,
      persistence,
      autoCommit: false,
    })
  const first = await open()
  connection.setOnline(false)
  update(() => {
    draft(first).title = "offline draft"
  })
  await first.whenPersisted()
  first.dispose()
  const records = persistence.docs.get(sd.docId)!
  const key = [...records.keys()].find((k) => k.startsWith("h/"))!
  const snapshot = JSON.parse(new TextDecoder().decode(records.get(key)))
  snapshot.through = [null]
  records.set(key, new TextEncoder().encode(JSON.stringify(snapshot)))
  connection.setOnline(true)
  const second = await open()
  try {
    await second.whenSynced()
    expect(second.getSyncedState().title).toBe("offline draft")
  } finally {
    second.dispose()
  }
})
