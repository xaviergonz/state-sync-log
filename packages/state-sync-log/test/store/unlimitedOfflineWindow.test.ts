import { describe, expect, it } from "vitest"
import { draft, StateSyncLogDoc, StateSyncLogStore, update } from "../../src/index"
import { StateSyncLogSqliteStoreStorage } from "../../src/sqlite"
import { StateSyncLogMemoryStoreStorage } from "../../src/store/StateSyncLogMemoryStoreStorage"
import type { StateSyncLogStoreStorage } from "../../src/store/StateSyncLogStoreStorage"
import { appendArgs, flakyConnection, forgetIdleWriters, handTx } from "../utils"

const DAY_MS = 24 * 60 * 60 * 1000

describe("offlineWindowMs", () => {
  it("accepts Infinity", () => {
    const store = new StateSyncLogStore({ offlineWindowMs: Number.POSITIVE_INFINITY })
    expect(store.offlineWindowMs).toBe(Number.POSITIVE_INFINITY)
    store.dispose()
  })

  it("still rejects NaN, negatives and -Infinity", () => {
    for (const offlineWindowMs of [Number.NaN, -1, Number.NEGATIVE_INFINITY]) {
      expect(() => new StateSyncLogStore({ offlineWindowMs })).toThrow(TypeError)
    }
  })
})

const storages: [string, () => { storage: StateSyncLogStoreStorage; close: () => void }][] = [
  ["memory", () => ({ storage: new StateSyncLogMemoryStoreStorage(), close: () => {} })],
  [
    "sqlite",
    () => {
      const storage = new StateSyncLogSqliteStoreStorage({ path: ":memory:" })
      return { storage, close: () => storage.close() }
    },
  ],
]

type State = { mine: number; theirs: number }

/**
 * A client edits offline on a log that ends at 0; another session writes entry 1 and never
 * again; a year later a commit comes, and then the client reconnects.
 */
async function offlineForAYear(storage: StateSyncLogStoreStorage, offlineWindowMs: number) {
  const clock = { now: 1_000 }
  const store = new StateSyncLogStore({ storage, now: () => clock.now, offlineWindowMs })
  const discarded: string[] = []
  const storeDoc = await store.createDoc<State>({ initialState: { mine: 0, theirs: 0 } })
  const connection = flakyConnection(storeDoc)
  const doc = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discarded.push(info.reason)
    },
  })
  try {
    connection.setOnline(false)
    update(() => {
      draft(doc).mine = 1
    })
    await storeDoc.createConnection().append(
      await appendArgs(storeDoc, [
        handTx({
          client: "other",
          seq: 1,
          ops: [{ kind: "set", path: [], key: "theirs", value: 1 }],
          ver: 1,
        }),
      ])
    )
    clock.now += 365 * DAY_MS
    await forgetIdleWriters(storeDoc)

    connection.setOnline(true)
    await doc.whenSynced()
    return { discarded, state: doc.getSyncedState() }
  } finally {
    doc.dispose()
    store.dispose()
  }
}

describe.each(
  storages
)("an offline client's unsent tx after a long time (%s storage)", (_, open) => {
  it("expires with a finite window, as the other session that wrote was forgotten", async () => {
    const { storage, close } = open()
    try {
      const { discarded, state } = await offlineForAYear(storage, 90 * DAY_MS)
      expect(discarded).toEqual(["expired"])
      expect(state).toEqual({ mine: 0, theirs: 1 })
    } finally {
      close()
    }
  })

  it("is sent and accepted with an Infinity window, as no session is forgotten", async () => {
    const { storage, close } = open()
    try {
      const { discarded, state } = await offlineForAYear(storage, Number.POSITIVE_INFINITY)
      expect(discarded).toEqual([])
      expect(state).toEqual({ mine: 1, theirs: 1 })
    } finally {
      close()
    }
  })
})
