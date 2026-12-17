import { describe, expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  type StateSyncLogDiscardInfo,
  StateSyncLogDoc,
  StateSyncLogError,
  update,
} from "../../src/index"
import { createTestStore, settle } from "../utils"

type State = { n: number }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** A function whose calls wait until they are let go. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

const set = (doc: StateSyncLogDoc<State>, n: number) =>
  update(() => {
    draft(doc).n = n
  })

describe("what a commit leaves behind", () => {
  it("commits the entries that came during a commit as soon as it ends, if nobody wrote for a while", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
    const inner = storeDoc.createConnection()
    let held: ReturnType<typeof gate> | null = gate()
    const connection: StateSyncLogConnection = {
      ...inner,
      commit: async (args) => {
        await held?.opened
        return inner.commit(args)
      },
    }
    const idleMs = 300
    const doc = await StateSyncLogDoc.load<State>({
      connection,
      autoCommit: { idleMs, maxEntries: 1000, turnDelayMs: { min: 0, max: 0 } },
    })
    set(doc, 1)
    await doc.whenSynced()
    // the idle commit of the first entry starts, and waits at the server
    await sleep(idleMs + 50)
    expect((await storeDoc.readCommittedState()).uncommittedEntries).toBe(1)

    // an entry lands meanwhile, and nobody writes after it for as long again
    set(doc, 2)
    await doc.whenSynced()
    await sleep(idleMs + 50)
    const waiting = held
    held = null
    waiting.open()
    // the commit that was due goes right after the one that ends: not another wait later
    await sleep(idleMs / 3)
    expect(await storeDoc.readCommittedState()).toMatchObject({
      lastIndex: 2,
      uncommittedEntries: 0,
      state: { n: 2 },
    })
    doc.dispose()
  })

  it("drops what is pending when a commit is refused for lack of permission", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
    const inner = storeDoc.createConnection()
    const commitHeld = gate()
    let appendHeld: ReturnType<typeof gate> | null = null
    const connection: StateSyncLogConnection = {
      ...inner,
      commit: async () => {
        await commitHeld.opened
        throw new StateSyncLogError("unauthorized")
      },
      append: async (entries) => {
        await appendHeld?.opened
        return inner.append(entries)
      },
    }
    const discarded: [StateSyncLogDiscardInfo<State>["reason"], number][] = []
    const doc = await StateSyncLogDoc.load<State>({
      connection,
      autoCommit: { maxEntries: 1, turnDelayMs: { min: 0, max: 0 } },
      beforeDiscardLocalChanges: (info) => {
        discarded.push([info.reason, info.transactions.length])
      },
    })
    set(doc, 1)
    await doc.whenSynced()
    await settle()
    // the commit is at the server. One edit is on its way, and another waits behind it
    appendHeld = gate()
    const onItsWay = set(doc, 2)
    const behind = set(doc, 3)
    expect(doc.getStatus().pendingTxs).toBe(2)

    commitHeld.open()
    await settle()
    expect(doc.getStatus().readOnly).toBe(true)
    appendHeld.open()
    appendHeld = null
    await settle()
    await settle()

    // the one that was on its way got in; the other one can never be sent, and is not kept
    expect(doc.getStatus()).toMatchObject({ pendingTxs: 0, stopped: null })
    expect(discarded).toEqual([["readOnly", 1]])
    expect(await onItsWay?.whenDecided()).toMatchObject({ kind: "accepted" })
    expect(await behind?.whenDecided()).toEqual({ kind: "rejected", reason: "discarded" })
    expect(doc.getState()).toEqual({ n: 2 })
    doc.dispose()
  })
})
