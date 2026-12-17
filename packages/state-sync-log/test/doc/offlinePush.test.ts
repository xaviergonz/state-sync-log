import { describe, expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogMemoryStoreStorage,
  type StateSyncLogOp,
  StateSyncLogStore,
} from "../../src/index"
import { appendArgs, backupOf, handTx, restoreBackup, settle } from "../utils"

type State = { a: number; b: number }

const tx = (client: string, seq: number, ops: StateSyncLogOp[]) =>
  handTx({ client, seq, ops, ver: 1 })

describe("entries pushed while offline bypass continuity verification", () => {
  it("does not apply pushed entries while offline and detects a restored server backup", async () => {
    const storage = new StateSyncLogMemoryStoreStorage()
    const store = new StateSyncLogStore({ storage, now: () => 1_000 })
    const storeDoc = await store.createDoc<State>({ initialState: { a: 0, b: 0 } })
    const raw = storeDoc.createConnection()

    // Take a backup at index 0.
    const backup = backupOf(store)

    // Client A stays subscribed on a connection whose next read fails transiently,
    // transitioning A to "offline" without closing its subscription.
    const innerA = storeDoc.createConnection()
    let failNextRead = false
    const aConn: StateSyncLogConnection = {
      ...innerA,
      sync: async (args) => {
        if (failNextRead) {
          failNextRead = false
          throw new StateSyncLogError("unavailable")
        }
        return innerA.sync(args)
      },
    }
    const a = await StateSyncLogDoc.load<State>({
      connection: aConn,
      autoCommit: false,
    })

    // Entry 1 lands in the original history: A reaches cursor 1 with { a: 1, b: 0 }.
    await raw.append(
      await appendArgs(store, [tx("orig", 1, [{ kind: "set", path: [], key: "a", value: 1 }])])
    )
    await settle()
    expect(a.getSyncedState()).toEqual({ a: 1, b: 0 })

    // A transient read failure puts A into "offline" with catchingUp === null.
    failNextRead = true
    a.resync()
    await settle()
    expect(a.getStatus().connection).toBe("offline")

    // The server is restored from the backup at index 0, and another client writes a new history.
    await restoreBackup(store, backup)
    await raw.append(
      await appendArgs(store, [tx("other", 1, [{ kind: "set", path: [], key: "a", value: 999 }])])
    )
    await raw.append(
      await appendArgs(store, [tx("other", 2, [{ kind: "set", path: [], key: "b", value: 2 }])])
    )
    await settle()

    // Now A resyncs, and finds out.
    a.resync()
    await expect.poll(() => a.getStatus().stopped?.reason).toBe("historyReplaced")

    const fresh = await StateSyncLogDoc.load<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })

    try {
      expect(fresh.getSyncedState()).toEqual({ a: 999, b: 2 })
      // A must not apply pushed entry 2 while offline: it would be on top of an entry 1 the
      // store no longer has, and A would show { a: 1, b: 2 }, which no history ever had.
      expect(a.getSyncedState()).toEqual({ a: 1, b: 0 })
    } finally {
      a.dispose()
      fresh.dispose()
    }
  })
})
