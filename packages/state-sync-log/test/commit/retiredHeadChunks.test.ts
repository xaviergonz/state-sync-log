import { expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  type StateSyncLogPush,
  type StateSyncLogStatus,
} from "../../src/index"
import type { StateSyncLogStoreDoc } from "../../src/store/StateSyncLogStore"
import { createTestStore, settle } from "../utils"

// A client takes in place a head that is off the stride and behind it by fetching the chunks of
// it that it does not hold. A commit of another client may retire those chunks later, and they
// may expire: the client that commits after that head reads the log for the head there is now,
// and does not show itself offline. A head whose chunks are gone is asked for again and taken in
// place: the client never starts again from it.

type State = { items: string[] }

const options = { autoCommit: false as const }

const add = (doc: StateSyncLogDoc<State>, value: string) =>
  doc.emit([{ kind: "splice", path: ["items"], index: "end", deleteCount: 0, inserts: [value] }])

type Deaf = { on: boolean; once?: "gone" | "unavailable" | undefined }

/**
 * A connection that hears no pushes of `kind` while `deaf.on`, and whose next read of blobs
 * finds none of them (`once: "gone"`) or fails (`once: "unavailable"`).
 */
function connectionOf(
  storeDoc: StateSyncLogStoreDoc,
  kind: StateSyncLogPush["kind"],
  deaf: Deaf
): StateSyncLogConnection {
  const inner = storeDoc.createConnection()
  return {
    ...inner,
    getBlobs: async (keys) => {
      const { once } = deaf
      deaf.once = undefined
      if (once === "unavailable") throw new StateSyncLogError("unavailable")
      return once === "gone" ? keys.map(() => null) : inner.getBlobs(keys)
    },
    subscribe: (listener) =>
      inner.subscribe((push) => {
        if (!(deaf.on && push.kind === kind)) listener(push)
      }),
  }
}

const epochOf = (doc: StateSyncLogDoc<State>) =>
  (doc as unknown as { canon: { epoch: number } }).canon.epoch

/** `a` and `c` take in place the head of `b`, which is behind them. */
async function setup(once?: Deaf["once"]) {
  const { store, clock } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { items: [] } satisfies State })
  const bDeaf = { on: false }
  const aDeaf: Deaf = { on: false }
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
  aDeaf.once = once
  // how many times `a` started from a head, before it is told of the one of `b`
  const epoch = epochOf(a)
  // what `a` shows from when it hears of the head of `b`
  seen.length = 0
  await b.commit({ force: true })
  await settle()
  const dispose = () => {
    a.dispose()
    b.dispose()
    c.dispose()
    store.dispose()
  }
  return { store, clock, a, aDeaf, c, seen, epoch, dispose }
}

it("catches up, instead of going offline, when the chunks of the head it commits after were retired and expired", async () => {
  const { store, clock, a, aDeaf, c, seen, dispose } = await setup()
  expect(a.getStatus().uncommittedEntries).toBe(2)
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

it("takes in place, and never by starting again from it, a head whose chunks were gone when it asked for them", async () => {
  const { a, seen, epoch, dispose } = await setup("gone")
  // the same read asked for the head again, and took it in place
  expect(epochOf(a)).toBe(epoch)
  expect(seen).not.toContain("offline")
  expect(a.getStatus()).toMatchObject({ connection: "live", uncommittedEntries: 2 })
  expect(a.getSyncedState()).toEqual({ items: ["b1", "a1", "a2"] })
  dispose()
})

it("takes in place, and never by starting again from it, a head whose chunks it could not fetch at first", async () => {
  const { a, seen, epoch, dispose } = await setup("unavailable")
  expect(seen).toContain("offline")
  a.resync()
  await settle()
  expect(epochOf(a)).toBe(epoch)
  expect(a.getStatus()).toMatchObject({ connection: "live", uncommittedEntries: 2 })
  expect(a.getSyncedState()).toEqual({ items: ["b1", "a1", "a2"] })
  dispose()
})
