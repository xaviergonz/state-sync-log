import { expect, it } from "vitest"
import {
  failValidation,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  type StateSyncLogTxRejected,
} from "../../src/index"
import { createTestStore, flakyConnection, headOf, settle } from "../utils"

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

it("takes the head it fetched to take in place, even when its own commit lands while the fetch runs", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { items: [] } satisfies State })
  const add = (doc: StateSyncLogDoc<State>, value: string) =>
    doc.emit([{ kind: "splice", path: ["items"], index: "end", deleteCount: 0, inserts: [value] }])

  // a's commit reaches the store late and its answer comes back later still, it loses pushes
  // for a while (and is told so), and the state of a head it fetches comes slowly
  const innerA = flakyConnection(storeDoc)
  let commitArrives: PromiseWithResolvers<void> | null = null
  let commitAnswered: PromiseWithResolvers<void> | null = null
  let fetched: PromiseWithResolvers<void> | null = null
  let losing = false
  const connectionA: StateSyncLogConnection = {
    ...innerA,
    subscribe: (listener) =>
      innerA.subscribe((push) => {
        if (!losing) listener(push)
      }),
    commit: async (args) => {
      const [arrives, answered] = [commitArrives, commitAnswered]
      commitArrives = commitAnswered = null
      await arrives?.promise
      const result = await innerA.commit(args)
      await answered?.promise
      return result
    },
    getBlobs: async (keys) => {
      const held = fetched
      fetched = null
      const blobs = await innerA.getBlobs(keys)
      await held?.promise
      return blobs
    },
  }
  // b's first commit is refused after a while: a chunk of it expired, and it commits again
  const innerB = storeDoc.createConnection()
  let expires: PromiseWithResolvers<void> | null = null
  const connectionB: StateSyncLogConnection = {
    ...innerB,
    commit: async (args) => {
      const held = expires
      expires = null
      if (held === null) return innerB.commit(args)
      await held.promise
      throw new StateSyncLogError("missingBlob")
    },
  }
  const a = await StateSyncLogDoc.load<State>({ connection: connectionA, autoCommit: false })
  const b = await StateSyncLogDoc.load<State>({ connection: connectionB, autoCommit: false })

  add(a, "a1")
  await settle()
  commitArrives = Promise.withResolvers<void>()
  commitAnswered = Promise.withResolvers<void>()
  const releaseArrival = commitArrives.resolve
  const releaseAnswer = commitAnswered.resolve
  const aCommitted = a.commit({ force: true })
  await settle()
  add(b, "b1")
  await settle()
  expires = Promise.withResolvers<void>()
  const expire = expires.resolve
  const bCommitted = b.commit({ force: true })
  await settle()
  add(b, "b2")
  await settle()
  expect(a.getStatus().uncommittedEntries).toBe(3)

  // a's head lands (through 1, head 2), then b's (through 2, head 3), both behind a's cursor
  losing = true
  releaseArrival()
  await settle()
  expire()
  await bCommitted
  await settle()
  expect(await headOf(innerB)).toMatchObject({ headVersion: 3, through: 2 })

  // a is told it lost pushes and reads: b's head is off the stride and behind it, so a fetches it
  fetched = Promise.withResolvers<void>()
  const releaseFetch = fetched.resolve
  losing = false
  innerA.push({ kind: "behind" })
  await settle()
  // its own answer lands while the fetch runs
  releaseAnswer()
  await aCommitted
  await settle()
  releaseFetch()
  await settle()

  expect(a.getStatus()).toMatchObject({ connection: "live", uncommittedEntries: 1 })
  await a.commit({ force: true })
  expect(await headOf(innerA)).toMatchObject({ headVersion: 4, through: 3 })
  a.dispose()
  b.dispose()
})
