import { expect, it } from "vitest"
import { StateSyncLogDoc, StateSyncLogStore, type StateSyncLogSyncArgs } from "../../src/index"
import { StateSyncLogSqliteLocalPersistence } from "../../src/sqlite/localPersistence"

type State = { n: number }
type Options = Record<string, any>

const gate = () => Promise.withResolvers<void>()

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

// docs/06-offline-and-commits.md: a deletion found while loading rejects `load` with notFound
it("a cold load that is told of the deletion rejects", async () => {
  const { remote, disk, open } = await fixture()
  const c = remote.createConnection()
  const entered = gate()
  const release = gate()
  const loading = open({
    persistence: undefined,
    connection: {
      ...c,
      sync: async (args: StateSyncLogSyncArgs) => {
        const result = await c.sync(args)
        entered.resolve()
        await release.promise
        return result
      },
    },
  })
  await entered.promise
  await remote.delete()
  release.resolve()
  try {
    await expect(loading).rejects.toMatchObject({ code: "notFound" })
  } finally {
    ;(await loading.catch(() => null))?.dispose()
    disk.close()
  }
})
