import { expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogPush,
  type StateSyncLogStatus,
} from "../../src/index"
import type { StateSyncLogStoreDoc } from "../../src/store/StateSyncLogStore"
import { createTestStore, settle } from "../utils"

// A client that commits after a head it took without its chunks works out their keys first. A
// commit of another client may have retired those chunks meanwhile, and they may have expired:
// the client reads the log for the head there is now, and does not show itself offline.

type State = { items: string[] }

const options = { autoCommit: false as const }

const add = (doc: StateSyncLogDoc<State>, value: string) =>
  doc.emit([{ kind: "splice", path: ["items"], index: "end", deleteCount: 0, inserts: [value] }])

/** A connection that hears no pushes of `kind` while `deaf.on`, and whose blobs `lost` loses. */
function connectionOf(
  storeDoc: StateSyncLogStoreDoc,
  kind: StateSyncLogPush["kind"],
  deaf: { on: boolean; lost?: boolean }
): StateSyncLogConnection {
  const inner = storeDoc.createConnection()
  return {
    ...inner,
    getBlobs: async (keys) => (deaf.lost ? keys.map(() => null) : inner.getBlobs(keys)),
    subscribe: (listener) =>
      inner.subscribe((push) => {
        if (!(deaf.on && push.kind === kind)) listener(push)
      }),
  }
}

/** `a` and `c` take the head of `b`, which is behind them, without its chunks. */
async function setup() {
  const { store, clock } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { items: [] } satisfies State })
  const bDeaf = { on: false }
  const aDeaf: { on: boolean; lost?: boolean } = { on: false }
  const b = await StateSyncLogDoc.load<State>({
    connection: connectionOf(storeDoc, "entries", bDeaf),
    ...options,
  })
  const a = await StateSyncLogDoc.load<State>({
    connection: connectionOf(storeDoc, "head", aDeaf),
    ...options,
  })
  const c = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    ...options,
  })
  const seen: StateSyncLogStatus["connection"][] = []
  a.subscribeStatus((status) => {
    seen.push(status.connection)
  })

  add(b, "b1")
  await settle()
  bDeaf.on = true
  add(a, "a1")
  add(a, "a2")
  await settle()
  await b.commit({ force: true })
  await settle()
  expect(a.getStatus().uncommittedEntries).toBe(2)
  const dispose = () => {
    a.dispose()
    b.dispose()
    c.dispose()
    store.dispose()
  }
  return { store, clock, a, aDeaf, c, seen, dispose }
}

it("catches up, instead of going offline, when the chunks of the head it commits after were retired and expired", async () => {
  const { store, clock, a, aDeaf, c, seen, dispose } = await setup()
  // c commits after b, which retires the chunks of b's head; a does not hear of it, and the
  // retired chunks expire before a commits
  aDeaf.on = true
  await c.commit({ force: true })
  await settle()
  clock.now += store.blobGraceMs + 1
  await store.storage.deleteExpiredBlobs(clock.now)

  await a.commit()
  await settle()
  expect(seen).not.toContain("offline")
  expect(a.getStatus()).toMatchObject({ connection: "live", uncommittedEntries: 0 })
  expect(a.getSyncedState()).toEqual({ items: ["b1", "a1", "a2"] })
  dispose()
})

it("goes offline when a chunk of the head it commits after is still missing once it has read", async () => {
  const { a, aDeaf, seen, dispose } = await setup()
  aDeaf.lost = true
  seen.length = 0

  await expect(a.commit({ force: true })).rejects.toMatchObject({ code: "unavailable" })
  // it read once, and the second miss on the same head is a failure
  expect(seen).toEqual(["catchingUp", "live", "offline"])
  dispose()
})
