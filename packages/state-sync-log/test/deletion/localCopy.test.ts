import { describe, expect, it } from "vitest"
import { localOutboxStamp, putLocalOutboxTx } from "../../src/doc/localRecords"
import { FORMAT_TAG } from "../../src/encoding/codec"
import type { StateSyncLogDiscardInfo, StateSyncLogLocalWriteRequest } from "../../src/index"
import { draft, update } from "../../src/index"
import {
  createTestStore,
  flakyConnection,
  loadDoc,
  MemoryLocalPersistence,
  recordHeard,
  settle,
} from "../utils"

type State = { items: string[] }

/** A persistence whose next write can be held, or made to fail. */
class GatedPersistence extends MemoryLocalPersistence {
  gate: Promise<void> | null = null
  failNext = 0
  loads = 0
  reads: StateSyncLogLocalWriteRequest["read"][] = []

  override async load(docId: string) {
    this.loads++
    return super.load(docId)
  }

  override async write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void> {
    const { gate } = this
    this.gate = null
    if (gate) {
      await gate
    }
    this.reads.push(request.read)
    if (this.failNext > 0) {
      this.failNext--
      throw new Error("disk full")
    }
    return super.write(docId, request)
  }
}

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const connection = flakyConnection(storeDoc)
  const persistence = new GatedPersistence()
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const faults: string[] = []
  const doc = await loadDoc<State>({
    connection,
    persistence,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
    whileLoading: (doc) => recordHeard(doc, faults),
  })
  await doc.whenPersisted()
  const add = (item: string) =>
    update(() => {
      draft(doc).items.push(item)
    })
  return { storeDoc, docId: storeDoc.docId, connection, persistence, discards, faults, doc, add }
}

describe("the local copy of a document that was deleted", () => {
  it("is not written back by a write that was in course", async () => {
    const { storeDoc, docId, connection, persistence, discards, doc, add } = await setup()
    connection.setOnline(false)
    let release = () => {}
    persistence.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // its record is being written when the deletion is found out
    add("unsent")
    await settle()
    await storeDoc.delete()
    connection.setOnline(true)
    await settle()
    expect(doc.getStatus().stopped?.reason).toBe("documentDeleted")
    release()
    await settle()
    expect(discards.map((info) => info.reason)).toEqual(["documentDeleted"])
    expect(persistence.keys(docId)).toEqual([])
  })

  it("reads what other sessions left and deletes it in one transaction", async () => {
    const { storeDoc, docId, connection, persistence, discards, add } = await setup()
    connection.setOnline(false)
    add("unsent")
    await settle()
    await storeDoc.delete()
    persistence.loads = 0
    persistence.reads = []
    connection.setOnline(true)
    await settle()
    expect(discards.map((info) => info.transactions.length)).toEqual([1])
    expect(persistence.keys(docId)).toEqual([])
    // nothing is read apart from the write: nobody stores a tx in between
    expect(persistence.loads).toBe(0)
    expect(persistence.reads.filter((read) => read === "records")).toEqual(["records"])
  })

  it("is deleted at the next try when deleting it fails, without telling the hook again", async () => {
    const { storeDoc, docId, connection, persistence, discards, faults, add } = await setup()
    connection.setOnline(false)
    add("unsent")
    await settle()
    await storeDoc.delete()
    persistence.failNext = 1
    connection.setOnline(true)
    await settle()
    expect(faults).toEqual(["documentDeleted", "persistence"])
    expect(discards.map((info) => info.transactions.length)).toEqual([1])
    expect(persistence.keys(docId)).toEqual([])
  })

  it("keeps an unsent tx written by newer code, which it cannot show", async () => {
    const { storeDoc, docId, connection, persistence, discards, add } = await setup()
    const [generation] = persistence.histories(docId)
    const written = putLocalOutboxTx(
      generation,
      "another-session",
      1,
      localOutboxStamp(),
      0,
      new Uint8Array([FORMAT_TAG + 1, 1, 2, 3])
    ) as { key: string; bytes: Uint8Array }
    const newer = written.key
    persistence.docs.get(docId)!.set(newer, written.bytes)
    expect(persistence.data(docId)!.outboxes.map((outbox) => outbox.client)).toEqual([
      "another-session",
    ])
    connection.setOnline(false)
    add("unsent")
    await settle()
    await storeDoc.delete()
    connection.setOnline(true)
    await settle()
    expect(discards.map((info) => info.transactions.length)).toEqual([1])
    expect(persistence.keys(docId)).toEqual([newer])
  })
})
