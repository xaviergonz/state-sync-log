import { describe, expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogOp,
  type StateSyncLogSchema,
} from "../../src/index"
import { appendArgs, createTestStore, handTx, settle } from "../utils"

type V2 = { count: number }

const v2: StateSyncLogSchema<V2> = {
  version: 2,
  migrations: {
    2: (draft) => {
      draft.count = draft.n
      delete draft.n
    },
  },
}

const tx = (client: string, seq: number, ops: StateSyncLogOp[], ver = 1) =>
  handTx({ client, seq, ops, ver })

describe("readToTip after refreshHead restarts from an earlier head", () => {
  it("re-reads suffix entries after refreshHead restarts from a head behind the previous cursor", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: { n: 0 } })
    const raw = storeDoc.createConnection()

    // The document is upgraded to v2 by the first client that opens it, and entry 1 follows.
    const first = await StateSyncLogDoc.load<V2>({
      ...v2,
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })
    await first.whenSynced()
    await settle()
    first.dispose()
    await raw.append(
      await appendArgs(storeDoc, [
        tx("old", 1, [{ kind: "set", path: [], key: "count", value: 1 }], 2),
      ])
    )

    // Client B opens on v2 at cursor 1 and starts a commit through index 1,
    // paused right before registering the commit on the store.
    const innerB = storeDoc.createConnection()
    let bAtCommit!: () => void
    const bReachedCommit = new Promise<void>((resolve) => {
      bAtCommit = resolve
    })
    let releaseB!: () => void
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve
    })
    const bConn: StateSyncLogConnection = {
      ...innerB,
      commit: async (args) => {
        bAtCommit()
        await bGate
        return innerB.commit(args)
      },
    }
    const b = await StateSyncLogDoc.load<V2>({
      ...v2,
      connection: bConn,
      autoCommit: false,
    })
    const bCommit = b.commit()
    await bReachedCommit

    // Entry 2 arrives while B's commit (through 1) is in flight.
    await raw.append(
      await appendArgs(storeDoc, [
        tx("writer", 1, [{ kind: "set", path: [], key: "count", value: 2 }], 2),
      ])
    )

    // Client A loads on v2. Its first read(0, 500) returns entries [1, 2] under headVersion 1,
    // and before that read resolves, B's commit lands (headVersion 2, through 1), pushing the
    // head change to A (setting catchUpAgain = true). On the next loop iteration A reads(2, 500)
    // and gets { entries: [], headVersion: 2 }, restarts from head (cursor rewound to 1), and
    // returns without re-reading entry 2.
    const innerA = storeDoc.createConnection()
    let firstRead = true
    const aConn: StateSyncLogConnection = {
      ...innerA,
      sync: async (args) => {
        const result = await innerA.sync(args)
        if (firstRead) {
          firstRead = false
          releaseB()
          await bCommit
        }
        return result
      },
    }

    const a = await StateSyncLogDoc.load<V2>({
      ...v2,
      connection: aConn,
      autoCommit: false,
    })
    await settle()
    await Promise.all([a.whenSynced(), b.whenSynced()])

    const fresh = await StateSyncLogDoc.load<V2>({
      ...v2,
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })

    try {
      expect(fresh.getSyncedState()).toEqual({ count: 2 })
      expect(b.getSyncedState()).toEqual({ count: 2 })
      expect(a.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0, stopped: null })
      // Fails on current code: A stays live at cursor 1 with { count: 1 }, missing entry 2.
      expect(a.getSyncedState()).toEqual({ count: 2 })
    } finally {
      a.dispose()
      b.dispose()
      fresh.dispose()
    }
  })
})
