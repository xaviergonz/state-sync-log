import { describe, expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, flakyConnection, MemoryLocalPersistence } from "../utils"

type State = { items: number[] }

async function setup(maxBytes: number | undefined) {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const connection = flakyConnection(storeDoc)
  const persistence = new MemoryLocalPersistence()
  const open = () =>
    StateSyncLogDoc.load<State>({
      connection,
      persistence,
      autoCommit: false,
      ...(maxBytes === undefined ? null : { maxOutboxBytes: maxBytes }),
    })
  return { connection, open }
}

const add = (doc: StateSyncLogDoc<State>) =>
  update(() => {
    draft(doc).items.push(7)
  })

/** Adds until the outbox is full, and returns how many edits it took. */
function fill(doc: StateSyncLogDoc<State>): number {
  let taken = 0
  for (;;) {
    try {
      add(doc)
    } catch (error) {
      expect(error).toMatchObject({ code: "outboxFull" })
      return taken
    }
    if (++taken > 1000) throw new Error("the outbox never fills")
  }
}

describe("maxOutboxBytes", () => {
  it("refuses an edit that does not fit, and leaves the document as it was", async () => {
    const { connection, open } = await setup(300)
    const doc = await open()
    connection.setOnline(false)

    const taken = fill(doc)
    expect(taken).toBeGreaterThan(1)
    expect(doc.getStatus().pendingTxs).toBe(taken)
    expect(doc.getState().items).toHaveLength(taken)
    // `emit` is refused as `update` is
    expect(() =>
      doc.emit([{ kind: "splice", path: ["items"], index: 0, deleteCount: 0, inserts: [1] }])
    ).toThrow(expect.objectContaining({ code: "outboxFull" }))
    expect(doc.getState().items).toHaveLength(taken)
    doc.dispose()
  })

  it("has room again once the edits are decided", async () => {
    const { connection, open } = await setup(300)
    const doc = await open()
    connection.setOnline(false)
    const taken = fill(doc)

    connection.setOnline(true)
    await doc.whenSynced()
    expect(doc.getStatus().pendingTxs).toBe(0)
    connection.setOnline(false)
    expect(fill(doc)).toBe(taken)
    expect(doc.getState().items).toHaveLength(taken * 2)
    doc.dispose()
  })

  it("counts the edits an earlier session left unsent", async () => {
    const { connection, open } = await setup(300)
    const first = await open()
    connection.setOnline(false)
    const taken = fill(first)
    await first.whenPersisted()
    first.dispose()

    const second = await open()
    expect(second.getStatus().pendingTxs).toBe(taken)
    expect(() => add(second)).toThrow(expect.objectContaining({ code: "outboxFull" }))
    second.dispose()
  })

  it("is no limit when it is not given", async () => {
    const { connection, open } = await setup(undefined)
    const doc = await open()
    connection.setOnline(false)
    for (let i = 0; i < 500; i++) add(doc)
    expect(doc.getStatus().pendingTxs).toBe(500)
    doc.dispose()
  })
})
