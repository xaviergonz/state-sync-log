import { expect, it } from "vitest"
import {
  draft,
  failValidation,
  type StateSyncLogConnection,
  type StateSyncLogFault,
  type StateSyncLogPush,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { loadDoc, settle, storedHead } from "../utils"

type State = { items: string[] }

/**
 * A connection that can stop hearing of entries, by push or by answer: its document stays where
 * it is, as one that lags behind the log would, and commits from there.
 */
function deafToEntries(inner: StateSyncLogConnection) {
  let deaf = false
  const connection: StateSyncLogConnection = {
    ...inner,
    subscribe: (listener) =>
      inner.subscribe((push: StateSyncLogPush) => {
        if (!(deaf && push.kind === "entries")) listener(push)
      }),
    sync: async (request) => {
      const answer = await inner.sync(request)
      return deaf && answer.kind === "ok"
        ? { ...answer, entries: [], lastIndex: answer.entriesAfter }
        : answer
    },
  }
  return {
    connection,
    stopHearing: () => {
      deaf = true
    },
  }
}

it("loads whole the head it reads again after one that disagreed with its replay", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const open = (connection: StateSyncLogConnection) =>
    loadDoc<State>({ connection, autoCommit: false })

  const writer = await open(storeDoc.createConnection())
  // two that commit what they have, each from where it stopped hearing of entries
  const first = deafToEntries(storeDoc.createConnection())
  const second = deafToEntries(storeDoc.createConnection())
  const firstDoc = await open(first.connection)
  const secondDoc = await open(second.connection)

  // the one of the test rejects what everyone else accepts, so its replay is another one
  const inner = storeDoc.createConnection()
  const faults: StateSyncLogFault[] = []
  let armed = false
  let blobCalls = 0
  const diverged = await loadDoc<State>({
    validate: (state) => {
      if (state.items.includes("bad")) failValidation()
    },
    connection: {
      ...inner,
      getBlobs: async (keys) => {
        if (!armed || blobCalls++ > 0) return inner.getBlobs(keys)
        // while the first head is being read another one is registered, past it and short of
        // where this client is, and what the first one had is gone
        await secondDoc.commit({ force: true })
        expect((await storedHead(storeDoc))?.through).toBe(66)
        return keys.map(() => null)
      },
    },
    autoCommit: false,
    whileLoading: (loader) => loader.subscribeFault((fault) => faults.push(fault)),
  })

  const write = async (count: number) => {
    for (let i = 0; i < count; i++) {
      update(() => {
        const root = draft(writer)
        root.items.push(root.items.length === 0 ? "bad" : `item ${root.items.length}`)
      })
    }
    await writer.whenSynced()
    await settle()
  }
  await write(64)
  first.stopHearing()
  await write(2)
  second.stopHearing()
  await write(4)
  expect(diverged.getState().items.length).toBe(69)
  expect(writer.getState().items.length).toBe(70)

  armed = true
  // a head at 64, where the one that diverged can compare, and then one at 66, where it cannot
  await firstDoc.commit({ force: true })
  await settle()
  await settle()
  // the head at 66 was read whole: it has what this client had rejected. (What came after it
  // this client rejects again, as its rules say: that is its own business.)
  expect(blobCalls).toBeGreaterThan(1)
  expect(diverged.getState().items).toStrictEqual(writer.getState().items.slice(0, 66))
  expect(faults).toEqual([{ kind: "divergence", through: 64 }])
  for (const doc of [writer, firstDoc, secondDoc, diverged]) doc.dispose()
})
