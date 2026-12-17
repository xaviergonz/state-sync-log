import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, StateSyncLogStore, update } from "../../src/index"
import { MemoryLocalPersistence, settle } from "../utils"

// `whenPersisted()` is what an application awaits before it closes the storage: it resolves
// when nothing the document has asked of the disk is still to be done.

type State = { n: number }

/** A local persistence whose writes wait while `hold` is set. */
function gatedPersistence() {
  const persistence = new MemoryLocalPersistence()
  const control = { hold: false, release: () => {} }
  const write = persistence.write.bind(persistence)
  persistence.write = async (docId, request) => {
    if (control.hold) {
      await new Promise<void>((resolve) => {
        control.release = resolve
      })
    }
    return write(docId, request)
  }
  return { persistence, control }
}

async function setup() {
  const store = new StateSyncLogStore()
  store.dispose()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const { persistence, control } = gatedPersistence()
  const doc = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    persistence,
    autoCommit: false,
  })
  await doc.whenSynced()
  await doc.whenPersisted()
  return { storeDoc, persistence, control, doc }
}

it("waits for an entry that a listener has been told of", async () => {
  const { storeDoc, persistence, control, doc } = await setup()
  const other = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  control.hold = true
  let persisted = false
  doc.subscribe((_state, change) => {
    if (change.source === "remote") {
      void doc.whenPersisted().then(() => {
        persisted = true
      })
    }
  })
  const before = persistence.keys(storeDoc.docId).length
  update(() => {
    draft(other).n = 1
  })
  await other.whenSynced()
  await settle()
  expect(doc.getState()).toEqual({ n: 1 })
  expect(persisted).toBe(false)
  control.hold = false
  control.release()
  await settle()
  expect(persisted).toBe(true)
  expect(persistence.keys(storeDoc.docId).length).toBeGreaterThan(before)
  doc.dispose()
  other.dispose()
})

it("waits for the local copy of a deleted document to be gone", async () => {
  const { storeDoc, persistence, control, doc } = await setup()
  expect(persistence.keys(storeDoc.docId)).not.toEqual([])
  control.hold = true
  await storeDoc.delete()
  await settle()
  expect(doc.getStatus().stopped?.reason).toBe("documentDeleted")
  let persisted = false
  void doc.whenPersisted().then(() => {
    persisted = true
  })
  await settle()
  expect(persisted).toBe(false)
  control.hold = false
  control.release()
  await settle()
  expect(persisted).toBe(true)
  expect(persistence.keys(storeDoc.docId)).toEqual([])
  doc.dispose()
})
