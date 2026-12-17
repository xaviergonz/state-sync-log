import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogDiscardInfo,
  StateSyncLogDoc,
  StateSyncLogError,
  type StateSyncLogStore,
  type StateSyncLogStoreDoc,
  update,
} from "../../src/index"
import { createTestStore, flakyConnection, settle } from "../utils"

// A head took a pending edit out of the view: it may be in it. If the document ends before the
// log says, the edit is handed over with the view that had it, and not with the one of the
// end, where it is not.

type State = { items: string[] }

const endings = {
  documentDeleted: (_: StateSyncLogStore, storeDoc: StateSyncLogStoreDoc) => storeDoc.delete(),
  historyReplaced: (store: StateSyncLogStore) => store.resetGeneration(),
}

for (const [reason, end] of Object.entries(endings)) {
  it(`hands over an edit a head had hidden with the view that showed it (${reason})`, async () => {
    const { store, clock } = createTestStore(1_000)
    const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
    const open = async (discards: StateSyncLogDiscardInfo<State>[] = []) => {
      const connection = flakyConnection(storeDoc)
      const doc = await StateSyncLogDoc.load<State>({
        connection,
        autoCommit: false,
        beforeDiscardLocalChanges: (info) => {
          discards.push(info)
        },
      })
      const add = (item: string) =>
        update(() => {
          draft(doc).items.push(item)
        })!
      return { doc, connection, add }
    }
    const discards: StateSyncLogDiscardInfo<State>[] = []
    const x = await open(discards)
    const { sync } = x.connection
    // sent, and whether it got there is not known
    x.connection.append = async () => {
      throw new StateSyncLogError("unavailable")
    }
    const a1 = x.add("A1")
    await settle()
    x.connection.setOnline(false)
    const write = async (items: string[], commit: boolean) => {
      const peer = await open()
      for (const item of items) {
        peer.add(item)
        await peer.doc.whenSynced()
        if (commit) {
          await peer.doc.commit({ force: true })
          commit = false
        }
      }
      peer.doc.dispose()
    }
    await write(["Z0"], false)
    clock.now += 60_000
    // a head that forgets the author of Z0, and more log than one answer brings
    await write(["P1", "P2", "P3"], true)

    let calls = 0
    let shown: string[] = []
    let a2: ReturnType<typeof x.add> | undefined
    x.connection.sync = async (args) => {
      if (++calls === 2) {
        // on the head, with the first edit hidden: one more, which is shown, and the end
        expect(x.doc.getStatus().hiddenTxs).toBe(1)
        a2 = x.add("A2")
        shown = x.doc.getState().items
        await end(store, storeDoc)
      }
      return sync({ ...args, limit: 1 })
    }
    x.connection.setOnline(true)
    await settle()
    await settle()

    expect(x.doc.getStatus().stopped?.reason).toBe(reason)
    expect(discards.map((info) => info.reason)).toEqual([reason, reason])
    const handed = new Map(
      discards.flatMap((info) =>
        info.transactions.map(({ id }) => [id, info.optimisticState?.items] as const)
      )
    )
    expect(handed.get(a1.id)).toEqual(["A1"])
    expect(shown.filter((item) => item.startsWith("A"))).toEqual(["A2"])
    expect(handed.get(a2?.id as string)).toEqual(shown)
    x.doc.dispose()
  })
}
