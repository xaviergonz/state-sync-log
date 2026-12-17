import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, type StateSyncLogDocOptions, update } from "../../src/index"
import {
  appendArgs,
  createTestStore,
  flakyConnection,
  forgetIdleWriters,
  handTx,
  MemoryLocalPersistence,
  settle,
} from "../utils"

// The hook that is told of work that is dropped is called at the drop, and nothing waits for
// it. The records of that work are deleted whatever the hook does, or returns.

type State = { n: number; m?: number }

async function setup(options: Partial<StateSyncLogDocOptions<State>> = {}) {
  const { store, clock } = createTestStore(100)
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const connection = flakyConnection(storeDoc)
  const persistence = new MemoryLocalPersistence()
  const doc = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: false,
    persistence,
    ...options,
  } as StateSyncLogDocOptions<State>)
  /** An edit made offline that the log leaves behind: it expires. */
  const expire = async () => {
    connection.setOnline(false)
    update(() => {
      draft(doc).n = 1
    })
    await doc.whenPersisted()
    await storeDoc.createConnection().append(
      await appendArgs(store, [
        handTx({
          client: "other",
          seq: 1,
          ops: [{ kind: "set", path: [], key: "m", value: 2 }],
          ver: 1,
        }),
      ])
    )
    clock.now += 200
    await forgetIdleWriters(storeDoc)
  }
  /** What a client that opens now sees. */
  const inStore = async () => {
    const reader = await StateSyncLogDoc.load<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
    reader.dispose()
    return reader.getSyncedState()
  }
  const stored = () =>
    (persistence.data(storeDoc.docId)?.outboxes ?? []).reduce((n, { txs }) => n + txs.length, 0)
  return { storeDoc, connection, persistence, doc, expire, stored, inStore }
}

it("is up to date, and sends, while the promise of the hook is pending", async () => {
  const calls: string[] = []
  const { doc, connection, expire, inStore } = await setup({
    beforeDiscardLocalChanges: (info) => {
      calls.push(info.reason)
      // work that never ends
      void new Promise(() => {})
    },
  })
  await expire()
  connection.setOnline(true)
  await doc.whenSynced()
  expect(calls).toEqual(["expired"])
  expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })

  update(() => {
    draft(doc).n = 7
  })
  await doc.whenSynced()
  expect(await inStore()).toEqual({ n: 7, m: 2 })
  doc.dispose()
})

it("deletes the records of what was dropped whatever the hook does", async () => {
  const hooks = {
    nothing: () => {},
    pending: () => new Promise<void>(() => {}) as unknown as void,
    throws: () => {
      throw new Error("the hook failed")
    },
    disposes: () => {},
  }
  for (const kind of Object.keys(hooks) as (keyof typeof hooks)[]) {
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown) => uncaught.push(error)
    process.on("uncaughtException", onUncaught)
    const { doc, connection, expire, stored } = await setup({
      beforeDiscardLocalChanges: () => {
        if (kind === "disposes") {
          doc.dispose()
        }
        hooks[kind]()
      },
    })
    await expire()
    expect(stored()).toBe(1)
    connection.setOnline(true)
    await settle()
    await doc.whenPersisted()
    expect([kind, stored()]).toEqual([kind, 0])
    process.off("uncaughtException", onUncaught)
    // a hook that fails does not go unnoticed
    expect(uncaught.map((error) => (error as Error).message)).toEqual(
      kind === "throws" ? ["the hook failed"] : []
    )
    doc.dispose()
  }
})

it("has everything in place when the hook runs: an edit made in it is sent", async () => {
  const seen: unknown[] = []
  const { doc, connection, expire, inStore } = await setup({
    beforeDiscardLocalChanges: (info) => {
      // the dropped edit is out of the document, and its handle is settled
      seen.push(info.optimisticState, doc.getState(), doc.getStatus().pendingTxs)
      update(() => {
        draft(doc).n = 5
      })
    },
  })
  await expire()
  connection.setOnline(true)
  await doc.whenSynced()
  // the view that had the edit is the one before the head that may hold it was read
  expect(seen).toEqual([{ n: 1 }, { n: 0, m: 2 }, 0])
  expect(await inStore()).toEqual({ n: 5, m: 2 })
  doc.dispose()
})

it("goes no further when the hook disposes of the document", async () => {
  const sent: number[] = []
  const { doc, connection, expire } = await setup({
    beforeDiscardLocalChanges: () => {
      doc.dispose()
    },
  })
  const { append } = connection
  connection.append = (args) => {
    sent.push(args.entries.length)
    return append(args)
  }
  await expire()
  connection.setOnline(true)
  await settle()
  expect(doc.getStatus().connection).not.toBe("live")
  expect(sent).toEqual([])
})

it("does not hand over again, when the document is deleted, what it handed over before", async () => {
  const calls: [string, number][] = []
  const { doc, connection, expire, storeDoc, stored } = await setup({
    beforeDiscardLocalChanges: (info) => {
      calls.push([info.reason, info.transactions.length])
    },
  })
  await expire()
  connection.setOnline(true)
  await doc.whenSynced()
  await doc.whenPersisted()
  expect(stored()).toBe(0)

  await storeDoc.delete()
  await settle()
  expect(doc.getStatus().stopped?.reason).toBe("documentDeleted")
  // the hook was not told of it again
  expect(calls).toEqual([["expired", 1]])
  expect(stored()).toBe(0)
})
