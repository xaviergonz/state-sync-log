import { expect, it } from "vitest"
import type { StateSyncLogLocalPersistence } from "../../src/doc/StateSyncLogLocalPersistence"
import { draft, StateSyncLogStore, update } from "../../src/index"
import { StateSyncLogSqliteLocalPersistence } from "../../src/sqlite/localPersistence"
import { changePlan, flakyConnection, loadDoc, recordHeard, settle } from "../utils"

it("the records of a replaced history are deleted at the second try, and its edits handed over once", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: { n: 0 } })
  const connection = flakyConnection(storeDoc)
  const disk = new StateSyncLogSqliteLocalPersistence({ path: ":memory:" })
  // the first deletion of outbox records fails
  let failures = 0
  let failDeletes = false
  const persistence: StateSyncLogLocalPersistence = {
    load: (docId) => disk.load(docId),
    write: (docId, request) =>
      disk.write(
        docId,
        changePlan(request, (writes) => {
          const outbox = writes.some(
            (write) => write.kind === "delete" && write.key.startsWith("o/")
          )
          if (failDeletes && failures === 0 && outbox) {
            failures++
            throw new Error("disk")
          }
          return writes
        })
      ),
  }
  const reasons: string[] = []
  const faults: string[] = []
  const doc = await loadDoc<{ n: number }>({
    connection,
    persistence,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      reasons.push(info.reason)
    },
  })
  recordHeard(doc, faults)
  try {
    connection.setOnline(false)
    const tx = update(() => {
      draft(doc).n = 42
    })!
    await doc.whenPersisted()
    await store.resetGeneration()
    failDeletes = true
    connection.setOnline(true)

    expect(await tx.whenDecided()).toEqual({ kind: "rejected", reason: "discarded" })
    await expect.poll(() => doc.getStatus().stopped?.reason).toBe("historyReplaced")
    await settle()
    expect(failures).toBe(1)
    expect(faults).toEqual(["historyReplaced", "persistence"])
    expect(reasons).toEqual(["historyReplaced"])
    // nothing of the old generation is left: only chunks, which are of no generation
    const keys = (await disk.load(storeDoc.docId)).map(({ key }) => key)
    expect(keys.filter((key) => !key.startsWith("c/"))).toEqual([])
  } finally {
    doc.dispose()
    store.dispose()
    disk.close()
  }
})
