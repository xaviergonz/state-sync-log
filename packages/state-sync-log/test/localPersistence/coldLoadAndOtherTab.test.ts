import { setTimeout as delay, setImmediate as tick } from "node:timers/promises"
import { expect, it } from "vitest"
import {
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
  type StateSyncLogSyncArgs,
} from "../../src/index"
import { StateSyncLogSqliteLocalPersistence } from "../../src/sqlite/localPersistence"

type State = { n: number }
type Options = Record<string, any>

const gate = () => Promise.withResolvers<void>()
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
void tick
void delay

it("a tab whose cold load fails does not erase what another tab saved meanwhile", async () => {
  const { remote, disk, open } = await fixture()
  const c = remote.createConnection()
  const entered = gate()
  const release = gate()
  const loading = open({
    connection: {
      ...c,
      sync: async (args: StateSyncLogSyncArgs) => {
        await c.sync(args)
        entered.resolve()
        await release.promise
        return unavailable()
      },
    },
  })
  await entered.promise
  const a = await open()
  set(a, 1)
  await a.whenSynced()
  await a.whenPersisted()
  a.dispose()
  expect((await disk.load(remote.docId)).some((r) => r.key.startsWith("e/"))).toBe(true)
  release.resolve()
  await expect(loading).rejects.toMatchObject({ code: "unavailable" })
  const offline = await open({ connection: { ...c, sync: unavailable } })
  try {
    expect(offline.getState().n).toBe(1)
  } finally {
    offline.dispose()
    disk.close()
  }
})
