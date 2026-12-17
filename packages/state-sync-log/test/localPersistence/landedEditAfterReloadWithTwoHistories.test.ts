import { expect, it } from "vitest"
import { localHeadKey, parseLocalKey } from "../../src/doc/localRecords"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, flakyConnection, MemoryLocalPersistence, settle } from "../utils"

// An edit that reached the log, whose answer was lost, is left in the outbox on disk; another
// client then commits a head that covers it. With two histories on disk the reload takes no
// head from disk, so the first sync asks about nobody and the edit is inherited hidden. It must
// not be handed to the discard hook before the store is asked whether it has it
// (algorithm.md sections 4 and 6).

type State = { x: number; y?: number }

async function landedButUnanswered() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { x: 0 } })
  const persistence = new MemoryLocalPersistence()
  const connection = flakyConnection(storeDoc)
  const a = await StateSyncLogDoc.load<State>({ connection, autoCommit: false, persistence })
  await a.whenSynced()
  const append = connection.append
  connection.loseNextAppendAnswer()
  connection.append = async (args) => {
    try {
      return await append(args)
    } finally {
      connection.setOnline(false)
    }
  }
  update(() => {
    draft(a).x = 1
  })
  await settle()
  await a.whenPersisted()
  a.dispose()
  const keys = () => persistence.keys(storeDoc.docId)
  expect(keys().filter((k) => k.startsWith("o/"))).toHaveLength(1)

  // another device commits a head that covers the edit
  const b = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  await b.whenSynced()
  expect(b.getState().x).toBe(1)
  await b.commit({ force: true })
  b.dispose()

  // a second history on disk: the reload takes neither head
  const records = persistence.docs.get(storeDoc.docId)!
  const headKey = keys().find((k) => k.startsWith("h/"))!
  const parsed = parseLocalKey(headKey)
  if (parsed?.kind !== "head") {
    throw new Error("expected a head record")
  }
  records.set(localHeadKey("oldgen/oldinc", parsed.version), records.get(headKey)!)
  return { storeDoc, persistence }
}

it("does not discard as read-only an edit already in the log", async () => {
  const { storeDoc, persistence } = await landedButUnanswered()
  const discards: string[] = []
  const doc = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection({ readOnly: true }),
    autoCommit: false,
    persistence,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info.reason)
    },
  })
  await doc.whenSynced()
  await settle()
  expect(doc.getState()).toEqual({ x: 1 })
  expect(doc.getStatus()).toMatchObject({ pendingTxs: 0 })
  expect(discards).toEqual([])
  doc.dispose()
})

it("does not discard as outdated an edit already in the log when the reload migrates", async () => {
  const { storeDoc, persistence } = await landedButUnanswered()
  const discards: string[] = []
  const doc = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
    persistence,
    version: 2,
    migrations: {
      2: (state: State) => {
        state.y = 1
      },
    } as never,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info.reason)
    },
  })
  await doc.whenSynced()
  await settle()
  expect(doc.getState()).toEqual({ x: 1, y: 1 })
  expect(doc.getStatus()).toMatchObject({ pendingTxs: 0 })
  expect(discards).toEqual([])
  doc.dispose()
})
