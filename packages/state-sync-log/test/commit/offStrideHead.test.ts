import { expect, it } from "vitest"
import {
  failValidation,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogTxRejected,
} from "../../src/index"
import { createTestStore, settle } from "../utils"

type State = { items: string[] }

it("does not go back in time, nor reject a tx twice, to commit after another client's head", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { items: [] } satisfies State })
  const schema = {
    validate: (state: State) => {
      if (state.items.length > 3) failValidation("full")
    },
  }
  const add = (doc: StateSyncLogDoc<State>, value: string) =>
    doc.emit([{ kind: "splice", path: ["items"], index: "end", deleteCount: 0, inserts: [value] }])

  const a = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    ...schema,
    autoCommit: false,
  })
  const rejected: StateSyncLogTxRejected[] = []
  a.subscribeTxRejected((event) => rejected.push(event))
  const lengths: number[] = []
  a.subscribe(() => lengths.push(a.getSyncedState().items.length))

  // b stops hearing about new entries for a moment: it is behind when it commits
  const inner = storeDoc.createConnection()
  let deaf = false
  const connection: StateSyncLogConnection = {
    ...inner,
    subscribe: (listener) =>
      inner.subscribe((push) => {
        if (!(deaf && push.kind === "entries")) listener(push)
      }),
  }
  const b = await StateSyncLogDoc.load<State>({ connection, ...schema, autoCommit: false })
  const c = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    ...schema,
    autoCommit: false,
  })

  add(b, "b1")
  await settle()
  deaf = true
  add(a, "a1")
  await settle()
  // c fills the list just before a's next edit lands: the log rejects it
  add(c, "c1")
  add(a, "a2")
  await settle()
  expect(a.getSyncedState().items).toEqual(["b1", "a1", "c1"])
  expect(rejected.length).toBe(1)

  // b, at index 1, commits on leaving: a head off the stride, behind a
  await b.commit({ force: true })
  await settle()
  expect(a.getStatus().uncommittedEntries).toBe(3)
  expect(a.getSyncedState().items).toEqual(["b1", "a1", "c1"])
  lengths.length = 0

  await a.commit()
  await settle()
  expect(a.getSyncedState().items).toEqual(["b1", "a1", "c1"])
  expect({
    // the canonical state a showed never lost entries it had already applied
    wentBackTo: lengths.filter((length) => length < 3),
    // and the tx the log rejected was reported once
    rejections: rejected.length,
  }).toEqual({ wentBackTo: [], rejections: 1 })
})
