import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogStore,
  type StateSyncLogStoreDoc,
  update,
} from "../../src/index"
import { appendArgs, codeOf, headOf, loadDoc, settle, writeHistoryOf, writerOf } from "../utils"

// What a client sends says which incarnation of the document it is for, and the store takes it
// only for that one: a write made for a document that was deleted, or that was given a new
// incarnation, never lands in the one that has its id now.

type State = { items: string[] }

const bytes = (...values: number[]) => new Uint8Array(values)

/** The ways a document can stop being the one a client wrote for. */
const replacements: [
  string,
  (store: StateSyncLogStore, storeDoc: StateSyncLogStoreDoc) => Promise<void>,
][] = [
  [
    "deleted and created again under its id",
    async (store, storeDoc) => {
      await storeDoc.delete()
      await store.createDoc<State>({ docId: storeDoc.docId, initialState: { items: ["new"] } })
    },
  ],
  ["given a new incarnation", (_store, storeDoc) => storeDoc.resetIncarnation()],
]

for (const [how, replace] of replacements) {
  it(`refuses an append, a commit and uploads made for a document ${how}`, async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
    // a connection opened by id, as a server keeps one for each document a client has open
    const connection = store.doc("x").createConnection()
    const append = await appendArgs(storeDoc, [bytes(1)])
    const stale = await writerOf(storeDoc)

    await replace(store, storeDoc)
    const now = store.doc("x")
    const before = await now.readCommittedState()
    const head = await headOf(connection)

    expect(await codeOf(connection.append(append))).toBe("historyMismatch")
    const commit = {
      expectedHeadVersion: head.headVersion,
      root: head.root,
      through: 0,
      keep: [],
      drop: [],
    }
    expect(await codeOf(connection.commit({ ...stale, ...commit }))).toBe("historyMismatch")
    const blobs = [{ key: "uploaded", bytes: bytes(2) }]
    expect(await codeOf(connection.putBlobs({ ...stale, blobs }))).toBe("historyMismatch")
    const keys = [head.root]
    expect(await codeOf(connection.touchBlobs({ ...stale, keys }))).toBe("historyMismatch")

    expect(await now.readCommittedState()).toEqual(before)
    expect(await connection.getBlobs(["uploaded"])).toEqual([null])
    // and the same calls, for the one there is now, are taken
    const current = await writeHistoryOf(now)
    const taken = await connection.append({ ...append, ...current })
    expect(taken.receipt).toMatchObject({ seq: append.firstSeq })
    await connection.putBlobs({ ...current, blobs })
    expect(await connection.getBlobs(["uploaded"])).toEqual([bytes(2)])
    store.dispose()
  })

  it(`lands no chunk of a commit in a document ${how} while they went up`, async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<State>({ docId: "x", initialState: { items: [] } })
    const inner = store.doc("x").createConnection()
    // the first batch of the upload is held on its way to the store
    const held = Promise.withResolvers<void>()
    const sent: string[] = []
    let first = true
    const connection: StateSyncLogConnection = {
      ...inner,
      putBlobs: async (args) => {
        sent.push(...args.blobs.map((blob) => blob.key))
        if (first) {
          first = false
          await held.promise
        }
        return inner.putBlobs(args)
      },
    }
    const doc = await loadDoc<State>({ connection, autoCommit: false })
    update(() => {
      draft(doc).items = Array.from({ length: 2000 }, (_, i) => `item ${i} ${"x".repeat(100)}`)
    })
    await doc.whenSynced()
    const committing = doc.commit({ force: true }).then(
      () => "committed",
      (error: { code?: string }) => error.code ?? "failed"
    )
    await settle()
    expect(sent.length).toBeGreaterThan(0)

    await replace(store, storeDoc)
    const now = store.doc("x")
    const before = await now.readCommittedState()
    held.resolve()
    expect(await committing).not.toBe("committed")
    await settle()

    expect(await now.readCommittedState()).toEqual(before)
    expect(await inner.getBlobs(sent.slice(0, 32))).toEqual(sent.slice(0, 32).map(() => null))
    doc.dispose()
    store.dispose()
  })
}
