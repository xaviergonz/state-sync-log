import { expect, it } from "vitest"
import { StateSyncLogDoc, StateSyncLogError, StateSyncLogStore } from "../../src/index"
import { StateSyncLogSqliteLocalPersistence } from "../../src/sqlite/localPersistence"

type State = { n: number }
type Options = Record<string, any>

const unavailable = async (): Promise<never> => {
  throw new StateSyncLogError("unavailable")
}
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

it("a document with a large saved outbox opens again", async () => {
  const { remote, disk, open } = await fixture()
  const c = remote.createConnection()
  const a = await open({ connection: { ...c, append: unavailable } })
  for (let n = 1; n <= 150_000; n++) {
    set(a, n)
  }
  await a.whenPersisted()
  expect(a.getStatus().pendingTxs).toBe(150_000)
  a.dispose()
  try {
    const b = await open({ connection: { ...c, sync: unavailable } })
    try {
      expect(b.getState().n).toBe(150_000)
    } finally {
      b.dispose()
    }
  } finally {
    disk.close()
  }
}, 120_000)
