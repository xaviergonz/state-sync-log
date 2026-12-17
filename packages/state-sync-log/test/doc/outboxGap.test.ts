import { describe, expect, it } from "vitest"
import { draft, type StateSyncLogDiscardInfo, StateSyncLogDoc, update } from "../../src/index"
import {
  createTestStore,
  flakyConnection,
  MemoryLocalPersistence,
  settle,
  storedHead,
} from "../utils"

type State = { items: number[] }

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const connection = flakyConnection(storeDoc)
  const persistence = new MemoryLocalPersistence()
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const open = () =>
    StateSyncLogDoc.load<State>({
      connection,
      persistence,
      autoCommit: false,
      beforeDiscardLocalChanges: (info) => {
        discards.push(info)
      },
    })
  const add = (doc: StateSyncLogDoc<State>, ...items: number[]) => {
    for (const item of items) {
      update(() => {
        draft(doc).items.push(item)
      })
    }
  }
  /** Loses the stored record of the tx with that sequence. */
  const lose = (seq: number) => {
    const records = persistence.docs.get(storeDoc.docId)!
    const key = [...records.keys()].find((k) => k.startsWith("o/") && k.endsWith(`/${seq}`))!
    expect(records.delete(key)).toBe(true)
  }
  const lastIndex = async () => (await storedHead(storeDoc))!.lastIndex
  return { storeDoc, connection, persistence, discards, open, add, lose, lastIndex }
}

const inserted = (info: StateSyncLogDiscardInfo<State>) =>
  info.transactions.map(({ ops }) => ops.flatMap((op) => (op as { inserts: number[] }).inserts))

describe("a tx after a gap in the outbox", () => {
  it("sends the txs before the gap and hands over the ones after it", async () => {
    const { connection, discards, open, add, lose, lastIndex, persistence, storeDoc } =
      await setup()
    const first = await open()
    connection.setOnline(false)
    add(first, 1, 2, 3, 4)
    await first.whenPersisted()
    first.dispose()
    lose(2)

    connection.setOnline(true)
    const again = await open()
    await again.whenSynced()
    await settle()
    expect(again.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
    expect(again.getState().items).toEqual([1])
    expect(discards).toHaveLength(1)
    expect(discards[0].reason).toBe("outOfSequence")
    expect(discards[0].optimisticState?.items).toEqual([1, 3, 4])
    // handed over once the log has been read, before the ones that can be sent are
    expect(discards[0].syncedState?.items).toEqual([])
    expect(inserted(discards[0])).toEqual([[3], [4]])
    // nothing that the log would refuse was sent to it
    expect(await lastIndex()).toBe(1)
    await again.whenPersisted()
    expect(persistence.data(storeDoc.docId)!.outboxes).toEqual([])

    // and the session goes on
    add(again, 5)
    await again.whenSynced()
    expect(again.getSyncedState().items).toEqual([1, 5])
    again.dispose()
  })

  it("hands over a tx whose sequence is past the one the log expects of its author", async () => {
    const { connection, discards, open, add, lose, lastIndex } = await setup()
    const first = await open()
    add(first, 1)
    await first.whenSynced()
    await settle()
    connection.setOnline(false)
    add(first, 2, 3)
    await first.whenPersisted()
    first.dispose()
    lose(2)

    connection.setOnline(true)
    const again = await open()
    await again.whenSynced()
    await settle()
    expect(again.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
    expect(again.getState().items).toEqual([1])
    expect(discards.map((info) => [info.reason, inserted(info)])).toEqual([
      ["outOfSequence", [[3]]],
    ])
    expect(await lastIndex()).toBe(1)
    again.dispose()
  })

  it("stops sending a tx the log has refused for its sequence", async () => {
    // found out from the answer of the store, not at the tip: it is not sent again for ever
    const { discards, open, add, lastIndex } = await setup()
    const doc = await open()
    add(doc, 1)
    await doc.whenSynced()
    await settle()
    // the store is told a sequence of this author that this session never used
    const { outbox } = doc as unknown as { outbox: { nextSeq: number } }
    outbox.nextSeq += 1
    add(doc, 3)
    await settle()
    await settle()
    expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
    expect(discards.map((info) => [info.reason, inserted(info)])).toEqual([
      ["outOfSequence", [[3]]],
    ])
    // the store took nothing of what it refused
    expect(await lastIndex()).toBe(1)
    expect(doc.getState().items).toEqual([1])
    doc.dispose()
  })
})
