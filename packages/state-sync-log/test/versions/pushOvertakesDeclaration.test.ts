import { setTimeout as delay, setImmediate as tick } from "node:timers/promises"
import { expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
} from "../../src/index"
import { StateSyncLogSqliteLocalPersistence } from "../../src/sqlite/localPersistence"

type State = { n: number }
type Options = Record<string, any>

const gate = () => Promise.withResolvers<void>()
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

it("an old client stops when the push of a newer version overtakes the answer to its declaration", async () => {
  const { remote, disk, open } = await fixture()
  const c = remote.createConnection()
  const entered = gate()
  const release = gate()
  let hold = false
  const connection: StateSyncLogConnection = {
    ...c,
    sync: async (args) => {
      const answer = await c.sync(args)
      if (hold) {
        entered.resolve()
        await release.promise
      }
      return answer
    },
  }
  const old = await open({ connection })
  set(old, 1)
  await old.whenSynced()
  hold = true
  old.resync()
  await entered.promise
  const next = await open({
    persistence: undefined,
    version: 2,
    validate: (s: State) => {
      if (s.n) {
        throw new StateSyncLogError("validation")
      }
    },
  })
  release.resolve()
  await tick()
  await delay(50)
  try {
    expect(next.getSyncedState().n).toBe(0)
    expect(old.getStatus().stopped?.reason).toBe("versionRequired")
  } finally {
    old.dispose()
    next.dispose()
    disk.close()
  }
})

it("a client that is loading asks again when the push of a newer version overtakes the answer", async () => {
  const { remote, disk, open } = await fixture()
  const c = remote.createConnection()
  const entered = gate()
  const release = gate()
  let calls = 0
  const connection: StateSyncLogConnection = {
    ...c,
    sync: async (args) => {
      const answer = await c.sync(args)
      if (calls++ === 0) {
        entered.resolve()
        await release.promise
      }
      return answer
    },
  }
  const loading = open({ connection })
  const outcome = loading.then(
    (doc) => {
      doc.dispose()
      return "loaded"
    },
    (error) => (error as StateSyncLogError).code
  )
  await entered.promise
  const next = await open({ persistence: undefined, version: 2 })
  release.resolve()
  try {
    expect(await outcome).toBe("versionRequired")
    // the stale answer was not taken: it declared again
    expect(calls).toBe(2)
  } finally {
    next.dispose()
    disk.close()
  }
})
