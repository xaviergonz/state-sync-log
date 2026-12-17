import { expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogSchema,
  StateSyncLogStore,
} from "../../src/index"

type State = { counter?: number; count?: number }

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

const v1: StateSyncLogSchema<State> = {}
const v2: StateSyncLogSchema<State> = {
  version: 2,
  migrations: {
    2: (draft: any) => {
      draft.count = draft.counter
      delete draft.counter
    },
  },
}

/** A connection whose pushes can be held back. */
function deaf(inner: StateSyncLogConnection) {
  const control = { deaf: false }
  const connection: StateSyncLogConnection = {
    ...inner,
    subscribe: (listener) =>
      inner.subscribe((push) => {
        if (!control.deaf) listener(push)
      }),
  }
  return { connection, control }
}

it("a rejection of a tx of this client is reported once", async () => {
  const store = new StateSyncLogStore()
  store.dispose()
  const storeDoc = await store.createDoc<State>({ initialState: { counter: 0 } })
  // written under version 1, so that version 2 finds a document to migrate
  const old = await StateSyncLogDoc.load<State>({
    ...v1,
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  old.emit([{ kind: "set", path: [], key: "counter", value: 1 }])
  await old.whenSynced()
  old.dispose()

  const a = await StateSyncLogDoc.load<State>({
    ...v2,
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  const committer = deaf(storeDoc.createConnection())
  const b = await StateSyncLogDoc.load<State>({
    ...v2,
    connection: committer.connection,
    autoCommit: false,
  })
  const reports: string[] = []
  a.subscribeTxRejected((event) => reports.push(`${event.txId} ${event.reason}`))

  // b does not hear of what a writes next
  committer.control.deaf = true
  // a tx of a that the log rejects: the expectation does not hold
  const other = await StateSyncLogDoc.load<State>({
    ...v2,
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  const key = "count" in a.getState() ? "count" : "counter"
  other.emit([{ kind: "set", path: [], key, value: 5 }])
  a.emit([
    { kind: "expect", path: [key], value: 1 },
    { kind: "set", path: [], key, value: 2 },
  ])
  await settle()
  expect(reports).toHaveLength(1)

  // b commits what it has: a head of version 2, through an index a is already past
  await b.commit({ force: true })
  committer.control.deaf = false
  await settle()
  await a.whenSynced()
  expect(reports).toHaveLength(1)
})
