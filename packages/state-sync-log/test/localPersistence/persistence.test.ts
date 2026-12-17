import { describe, expect, it } from "vitest"
import {
  draft,
  failValidation,
  type StateSyncLogDiscardInfo,
  type StateSyncLogDoc,
  type StateSyncLogDocOptions,
  type StateSyncLogFault,
  type StateSyncLogTxRejected,
  update,
} from "../../src/index"
import {
  createTestStore,
  flakyConnection,
  type LoadOptions,
  loadDoc,
  MemoryLocalPersistence,
  settle,
} from "../utils"

type State = { values: string[] }

async function setup() {
  const { store, clock } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { values: [] } })
  const persistence = new MemoryLocalPersistence()
  const open = async (options: Partial<LoadOptions<State>> = {}, online = true) => {
    const connection = flakyConnection(storeDoc)
    connection.setOnline(online)
    const doc = await loadDoc<State>({
      connection,
      autoCommit: false,
      persistence,
      ...options,
    } as StateSyncLogDocOptions<State>)
    return { doc, connection }
  }
  return { storeDoc, clock, persistence, open }
}

const push = (doc: StateSyncLogDoc<State>, value: string) =>
  update(() => {
    draft(doc).values.push(value)
  })

describe("local persistence", () => {
  it("opens without the network once there is a local copy", async () => {
    const { open, persistence } = await setup()
    const { doc: first } = await open()
    push(first, "a")
    await first.whenSynced()
    await first.whenPersisted()
    first.dispose()
    expect(persistence.docs.size).toBe(1)

    const { doc: second, connection } = await open({}, false)
    expect(second.getState().values).toEqual(["a"])
    await settle()
    expect(second.getStatus().connection).toBe("offline")

    push(second, "b")
    connection.setOnline(true)
    await second.whenSynced()
    const { doc: other } = await open({ persistence: undefined })
    expect(other.getState().values).toEqual(["a", "b"])
  })

  it("fails to open offline when there is no local copy", async () => {
    const { open } = await setup()
    await expect(open({}, false)).rejects.toMatchObject({ code: "unavailable" })
  })

  it("sends the outbox a previous session left behind", async () => {
    const { open } = await setup()
    const { doc: first, connection } = await open()
    connection.setOnline(false)
    const txId = push(first, "written offline")
    push(first, "and this")
    await first.whenPersisted()
    first.dispose()

    const rejected: StateSyncLogTxRejected[] = []
    const { doc: second, connection: secondConnection } = await open(
      { whileLoading: (doc) => doc.subscribeTxRejected((event) => rejected.push(event)) },
      false
    )
    expect(second.getState().values).toEqual(["written offline", "and this"])
    expect(second.getStatus().pendingTxs).toBe(2)
    const ownTx = push(second, "new session")
    expect(ownTx!.id.split(":")[0]).not.toBe(txId!.id.split(":")[0])

    secondConnection.setOnline(true)
    await second.whenSynced()
    const { doc: other } = await open({ persistence: undefined })
    expect(other.getState().values).toEqual(["written offline", "and this", "new session"])
    expect(rejected).toEqual([])

    // nothing is left to send for a third session
    await second.whenPersisted()
    second.dispose()
    const { doc: third } = await open({}, false)
    expect(third.getStatus().pendingTxs).toBe(0)
    expect(third.getState().values).toEqual(["written offline", "and this", "new session"])
  })

  it("does not send again an inherited tx that had already landed", async () => {
    const { open, storeDoc } = await setup()
    const { doc: first, connection } = await open()
    connection.loseNextAppendAnswer()
    push(first, "landed")
    await settle()
    await first.whenPersisted()
    first.dispose()

    const { doc: second } = await open()
    await second.whenSynced()
    expect(second.getState().values).toEqual(["landed"])
    expect((await storeDoc.readCommittedState()).lastIndex).toBe(1)
  })

  it("keeps what it has on disk small: a head plus the entries since", async () => {
    const { open, persistence, storeDoc } = await setup()
    const { doc } = await open()
    for (let i = 0; i < 600; i++) push(doc, `v${i}`)
    await doc.whenSynced()
    await doc.commit()
    await doc.whenPersisted()
    const data = persistence.data(storeDoc.docId)!
    expect(data.entries.length).toBeLessThan(64)
    expect(data.outboxes).toEqual([])
    doc.dispose()

    const { doc: again } = await open({}, false)
    expect(again.getState().values.length).toBe(600)
  })

  it("writes to disk only the chunks that changed since the last head", async () => {
    const { store } = createTestStore()
    const rows = Array.from({ length: 2000 }, (_, i) => `row ${i} ${"x".repeat(40)}`)
    const storeDoc = await store.createDoc({ initialState: { values: rows } })
    const persistence = new MemoryLocalPersistence()
    const doc = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
      persistence,
    })
    await doc.whenPersisted()
    const first = persistence.chunkBytesWritten
    expect(first).toBeGreaterThan(80_000)

    // edits in one place, and a head that covers them
    for (let i = 0; i < 300; i++) {
      update(() => {
        draft(doc).values[1000] = `edit ${i}`
      })
    }
    await doc.whenSynced()
    await doc.commit({ force: true })
    await doc.whenPersisted()
    expect(persistence.chunkBytesWritten - first).toBeGreaterThan(0)
    expect(persistence.chunkBytesWritten - first).toBeLessThan(first / 4)
    doc.dispose()

    const offline = flakyConnection(storeDoc)
    offline.setOnline(false)
    const again = await loadDoc<State>({
      connection: offline,
      persistence,
    })
    expect(again.getState().values[1000]).toBe("edit 299")
    expect(again.getState().values.length).toBe(2000)
    // nothing is left on disk from the states in between
    const { chunks } = persistence.data(storeDoc.docId)!
    expect(chunks.reduce((sum, chunk) => sum + chunk.bytes.length, 0)).toBeLessThan(first * 1.1)
  })

  it("decides again under its rules what the local copy has of code before it", async () => {
    const { open } = await setup()
    const { doc: first, connection } = await open()
    push(first, "odd")
    await first.whenSynced()
    connection.setOnline(false)
    push(first, "pending")
    await first.whenPersisted()
    first.dispose()

    const newCode = {
      version: 2,
      validate: (state: State) => {
        if (state.values.includes("odd")) failValidation()
      },
    }
    // without the network too: the copy holds what the store said, not what was made of it
    const { doc: offline } = await open(newCode, false)
    expect(offline.getState().values).toEqual(["pending"])
    offline.dispose()
    const { doc: second } = await open(newCode)
    await second.whenSynced()
    // re-decided under the new rules, and the old outbox was still sent
    expect(second.getState().values).toEqual(["pending"])
  })

  it("goes on in memory when the disk fails", async () => {
    const { open, persistence } = await setup()
    const faults: StateSyncLogFault[] = []
    const { doc } = await open({
      whileLoading: (doc) => doc.subscribeFault((fault) => faults.push(fault)),
    })
    persistence.failWrites = true
    push(doc, "a")
    await doc.whenPersisted()
    push(doc, "b")
    await doc.whenSynced()
    expect(faults.map((fault) => fault.kind)).toEqual(["persistence"])
    expect(doc.getState().values).toEqual(["a", "b"])

    // and what failed is written once the disk is back
    persistence.failWrites = false
    doc.resync()
    await doc.whenPersisted()
    doc.dispose()
    const { doc: again } = await open({}, false)
    expect(again.getState().values).toEqual(["a", "b"])
  })

  it("drops local data for a document that was deleted, after telling the application", async () => {
    const { open, persistence, storeDoc } = await setup()
    const { doc: first, connection } = await open()
    connection.setOnline(false)
    push(first, "lost")
    await first.whenPersisted()
    first.dispose()
    await storeDoc.delete()

    const discards: StateSyncLogDiscardInfo<State>[] = []
    const { doc: second, connection: secondConnection } = await open(
      { beforeDiscardLocalChanges: (info) => void discards.push(info) },
      false
    )
    expect(second.getState().values).toEqual(["lost"])
    secondConnection.setOnline(true)
    await settle()
    expect(second.getStatus().stopped?.reason).toBe("documentDeleted")
    expect(
      discards.map((info) => [info.reason, info.syncedState, info.transactions.length])
    ).toEqual([["documentDeleted", null, 1]])
    expect(persistence.docs.size).toBe(0)
  })

  it("restores through commits made while it was away", async () => {
    const { open } = await setup()
    const { doc: first } = await open()
    push(first, "a")
    await first.whenSynced()
    await first.whenPersisted()
    first.dispose()

    const { doc: other } = await open({ persistence: undefined })
    push(other, "b")
    await other.commit()
    push(other, "c")
    await other.whenSynced()

    const { doc: second } = await open()
    await second.whenSynced()
    expect(second.getState().values).toEqual(["a", "b", "c"])
    push(second, "d")
    await second.commit()
    expect(other.getState().values).toEqual(["a", "b", "c", "d"])
  })
})
