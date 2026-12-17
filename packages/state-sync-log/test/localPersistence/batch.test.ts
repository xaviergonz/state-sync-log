import { describe, expect, it } from "vitest"
import type {
  StateSyncLogLocalWrite,
  StateSyncLogLocalWriteRequest,
} from "../../src/doc/StateSyncLogLocalPersistence"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { changePlan, createTestStore, MemoryLocalPersistence, settle } from "../utils"

type State = { n: number; text: string }

/** Keeps what each batch wrote. */
class RecordingPersistence extends MemoryLocalPersistence {
  batches: StateSyncLogLocalWrite[][] = []

  override write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void> {
    return super.write(
      docId,
      changePlan(request, (planned) => {
        this.batches.push(planned)
        return planned
      })
    )
  }

  count(kind: "put" | "delete", prefix: string): number {
    return this.batches
      .flat()
      .filter((write) => write.kind === kind && write.key.startsWith(prefix)).length
  }
}

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0, text: "" } })
  const open = (persistence: MemoryLocalPersistence) =>
    StateSyncLogDoc.load<State>({
      connection: storeDoc.createConnection(),
      persistence,
      autoCommit: false,
    })
  return { storeDoc, open }
}

const set = (doc: StateSyncLogDoc<State>, n: number) =>
  update(() => {
    draft(doc).n = n
  })

describe("what a batch of local writes leaves out", () => {
  it("writes each entry once, and deletes none without a head that covers it", async () => {
    const { open, storeDoc } = await setup()
    const writer = await open(new MemoryLocalPersistence())
    const count = 600
    for (let i = 1; i <= count; i++) set(writer, i)
    await writer.whenSynced()

    // a client that reads that log in one go, and keeps a copy of what it read
    const persistence = new RecordingPersistence()
    const reader = await open(persistence)
    await reader.whenPersisted()
    expect(reader.getState().n).toBe(count)
    expect(persistence.count("put", "h/")).toBe(1)
    expect(persistence.count("put", "e/")).toBe(count)
    expect(persistence.count("delete", "e/")).toBe(0)

    // and what it left is a copy that loads to the same state, without the network
    reader.dispose()
    const again = await StateSyncLogDoc.load<State>({
      connection: {
        ...storeDoc.createConnection(),
        sync: () => new Promise(() => {}),
      },
      persistence,
      autoCommit: false,
    })
    expect(again.getState().n).toBe(count)
    again.dispose()
    writer.dispose()
  })

  it("writes no entry that a head of the same batch covers, and deletes the ones it does", async () => {
    const { open } = await setup()
    const persistence = new RecordingPersistence()
    const doc = await open(persistence)
    set(doc, 1)
    set(doc, 2)
    await doc.whenSynced()
    await doc.whenPersisted()
    expect(persistence.keys(doc.docId).filter((key) => key.startsWith("e/"))).toHaveLength(2)
    persistence.batches = []

    // an entry and the head that covers it, in the same turn
    const committed = doc.commit({ force: true })
    update(() => {
      draft(doc).text = "x".repeat(5000)
    })
    await committed
    await doc.whenSynced()
    await doc.commit()
    await doc.whenPersisted()

    const writes = persistence.batches.flat()
    expect(
      writes.filter((write) => write.kind === "put" && write.key.startsWith("h/"))
    ).toHaveLength(2)
    // the two that were there, and no more than the one written in between
    const deleted = writes.filter((write) => write.kind === "delete" && write.key.startsWith("e/"))
    expect(deleted.length).toBeGreaterThanOrEqual(2)
    expect(deleted.length).toBeLessThanOrEqual(3)
    expect(persistence.keys(doc.docId).filter((key) => key.startsWith("e/"))).toEqual([])

    doc.dispose()
    const again = await open(persistence)
    await settle()
    expect(again.getState()).toEqual({ n: 2, text: "x".repeat(5000) })
    again.dispose()
  })

  it("deletes the record of an edit of its own once, when its entry is read", async () => {
    const { open } = await setup()
    const persistence = new RecordingPersistence()
    const doc = await open(persistence)
    set(doc, 1)
    await doc.whenSynced()
    await doc.whenPersisted()
    expect(persistence.count("put", "o/")).toBe(1)
    expect(persistence.count("put", "e/")).toBe(1)
    expect(persistence.count("delete", "o/")).toBe(1)
    doc.dispose()
  })
})
