import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogAppendArgs,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogPush,
  update,
} from "../../src/index"
import { createTestStore, handTx, settle, writeHistoryOf } from "../utils"

// What a listener finds when it is called: the document whole (the state, the status and the
// handles of the edits say the same thing), and nothing more once it has disposed of it.

type State = { n: number; m?: number }

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const inner = storeDoc.createConnection()
  let listener: (push: StateSyncLogPush) => void = () => {}
  /** The appends of the document: they are not answered. */
  const appended: StateSyncLogAppendArgs[] = []
  const connection: StateSyncLogConnection = {
    ...inner,
    append: (args) => {
      appended.push(args)
      return new Promise(() => {})
    },
    subscribe: (given) => {
      listener = given
      return () => {}
    },
  }
  const doc = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: false,
  })
  const remote = (ver = 1, client = "other") => ({
    client,
    seq: 1,
    bytes: handTx({
      client,
      seq: 1,
      ver,
      ops: [{ kind: "set", path: [], key: "m", value: 1 }],
    }),
  })
  const { incarnation } = await writeHistoryOf(storeDoc)
  const push = (...entries: { client: string; seq: number; bytes: Uint8Array }[]) =>
    listener({
      kind: "entries",
      headVersion: 1,
      incarnation,
      entries: entries.map((entry, i) => ({ index: i + 1, ...entry })),
    })
  return { doc, appended, remote, push }
}

it("has decided an edit, and counts it out, when the change that decided it is heard", async () => {
  const { doc, appended, remote, push } = await setup()
  const tx = update(() => {
    draft(doc).n = 1
  })
  await settle()
  const seen: unknown[] = []
  doc.subscribe(() => {
    seen.push(
      tx?.decision?.kind ?? "pending",
      doc.getStatus().pendingTxs,
      doc.getStatus().uncommittedEntries
    )
    doc.dispose()
  })
  const statuses: number[] = []
  doc.subscribeStatus((status) => statuses.push(status.pendingTxs))
  // somebody else's edit and, behind it, the one of this document
  const [{ client, firstSeq: seq, entries }] = appended
  push(remote(), { client, seq, bytes: entries[0] })
  expect(seen).toEqual(["accepted", 0, 2])
  expect(await tx?.whenDecided()).toEqual({ kind: "accepted" })
  // disposed of by the listener: nobody else is told anything
  expect(statuses).toEqual([])
})

it("counts an edit as pending when the change it made is heard", async () => {
  const { doc } = await setup()
  const seen: number[] = []
  doc.subscribe(() => seen.push(doc.getStatus().pendingTxs))
  update(() => {
    draft(doc).n = 1
  })
  expect(seen).toEqual([1])
})

it("tells every listener of the status in the order it changed", async () => {
  const { doc } = await setup()
  const second: number[] = []
  doc.subscribeStatus((status) => {
    if (status.pendingTxs === 1) {
      update(() => {
        draft(doc).m = 2
      })
    }
  })
  doc.subscribeStatus((status) => second.push(status.pendingTxs))
  update(() => {
    draft(doc).n = 1
  })
  expect(second).toEqual([1, 2])
  expect(doc.getStatus().pendingTxs).toBe(2)
})

it("has applied what came before an entry of newer code when it stops for it", async () => {
  const { doc, remote, push } = await setup()
  const seen: unknown[] = []
  doc.subscribe((state) => seen.push(["change", state]))
  doc.subscribeStatus((status) => {
    if (status.stopped !== null) {
      seen.push(["stopped", doc.getState(), doc.getSyncedState()])
      doc.dispose()
    }
  })
  push(remote(), remote(2, "newer"))
  expect(seen).toEqual([
    ["change", { n: 0, m: 1 }],
    ["stopped", { n: 0, m: 1 }, { n: 0, m: 1 }],
  ])
})

it("has no pending edits left when it tells of the ones a deletion dropped", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const inner = storeDoc.createConnection()
  const seen: unknown[] = []
  let tx: ReturnType<typeof update> = null
  const doc = await StateSyncLogDoc.load<State>({
    connection: { ...inner, append: () => new Promise(() => {}) },
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      seen.push(
        info.reason,
        info.optimisticState,
        tx?.decision?.kind ?? "pending",
        doc.getStatus().pendingTxs
      )
    },
  })
  tx = update(() => {
    draft(doc).n = 3
  })
  await storeDoc.delete()
  await settle()
  expect(seen).toEqual(["documentDeleted", { n: 3 }, "rejected", 0])
  expect(doc.getStatus()).toMatchObject({ stopped: { reason: "documentDeleted" }, pendingTxs: 0 })
  // what the user was looking at stays on screen: there is no document to show instead
  expect(doc.getState()).toEqual({ n: 3 })
})
