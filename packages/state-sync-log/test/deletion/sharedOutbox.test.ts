import { expect, it, vi } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, flakyConnection, MemoryLocalPersistence, settle } from "../utils"

it("backs up a closed tab's pending edit before a reader clears the shared copy", async () => {
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: { draft: "" } })
  const persistence = new MemoryLocalPersistence()
  const options = { autoCommit: false as const, persistence }
  const connection = flakyConnection(sd)
  const writer = await StateSyncLogDoc.load<{ draft: string }>({ ...options, connection })
  connection.setOnline(false)
  update(() => {
    draft(writer).draft = "unsent"
  })
  await writer.whenPersisted()
  writer.dispose()
  expect(persistence.data(sd.docId)?.outboxes).toHaveLength(1)

  const backup = vi.fn()
  const reader = await StateSyncLogDoc.load({
    ...options,
    connection: sd.createConnection(),
    readOnly: true,
    beforeDiscardLocalChanges: backup,
  })
  try {
    await reader.whenSynced()
    await sd.delete()
    await settle()
    expect(persistence.data(sd.docId)).toBeNull()
    expect(backup).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "documentDeleted",
        transactions: [
          expect.objectContaining({
            ops: [{ kind: "set", path: [], key: "draft", value: "unsent" }],
          }),
        ],
      })
    )
  } finally {
    reader.dispose()
  }
})

it("does not hand over, as never sent, an edit of another tab that a reader saw get in", async () => {
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: { draft: "" } })
  const persistence = new MemoryLocalPersistence()
  const options = { autoCommit: false as const, persistence }
  const connection = flakyConnection(sd)
  const writer = await StateSyncLogDoc.load<{ draft: string }>({ ...options, connection })
  connection.setOnline(false)
  update(() => {
    draft(writer).draft = "sent later"
  })
  await writer.whenPersisted()
  expect(persistence.data(sd.docId)?.outboxes).toHaveLength(1)

  const backup = vi.fn()
  const reader = await StateSyncLogDoc.load<{ draft: string }>({
    ...options,
    connection: sd.createConnection(),
    readOnly: true,
    beforeDiscardLocalChanges: backup,
  })
  try {
    await reader.whenSynced()
    // the edit gets in, and the reader reads its entry, while the disk takes nothing: the
    // record of the edit stays on it, in the writes of both that wait to be tried again
    persistence.failWrites = true
    connection.setOnline(true)
    await writer.whenSynced()
    await settle()
    expect(reader.getState().draft).toBe("sent later")
    writer.dispose()
    expect(persistence.data(sd.docId)?.outboxes).toHaveLength(1)

    persistence.failWrites = false
    await sd.delete()
    await settle()
    expect(reader.getStatus().stopped?.reason).toBe("documentDeleted")
    // it was in the document that was deleted: not work that is being lost
    expect(backup).not.toHaveBeenCalled()
    expect(persistence.data(sd.docId)).toBeNull()
  } finally {
    reader.dispose()
  }
})
