import { setTimeout as delay } from "node:timers/promises"
import { expect, it } from "vitest"
import { StateSyncLogDoc, StateSyncLogStore } from "../../src/index"
import { StateSyncLogSqliteLocalPersistence } from "../../src/sqlite/localPersistence"

type State = { n: number }
type Options = Record<string, any>

const set = (doc: StateSyncLogDoc<State>, n: number) =>
  doc.emit([{ kind: "set", path: [], key: "n", value: n }])

async function fixture() {
  const store = new StateSyncLogStore()
  const remote = await store.createDoc({ initialState: { n: 0 } })
  const disk = new StateSyncLogSqliteLocalPersistence({ path: ":memory:" })
  const open = (options: Options = {}): Promise<StateSyncLogDoc<State>> =>
    StateSyncLogDoc.load<State>({
      connection: remote.createConnection(),
      persistence: disk,
      autoCommit: false,
      ...options,
    })
  return { store, remote, disk, open }
}

it("entries restored from disk and never committed are committed when idle", async () => {
  const { remote, disk, open } = await fixture()
  const a = await open()
  set(a, 1)
  await a.whenSynced()
  await a.whenPersisted()
  a.dispose()
  const b = await open({ autoCommit: { idleMs: 10, turnDelayMs: { min: 0, max: 0 } } })
  try {
    await b.whenSynced()
    expect(b.getSyncedState().n).toBe(1)
    await delay(200)
    expect(((await remote.readCommittedState()).state as State).n).toBe(1)
  } finally {
    b.dispose()
    disk.close()
  }
})
