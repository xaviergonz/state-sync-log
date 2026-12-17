import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogCommitArgs,
  StateSyncLogDoc,
  type StateSyncLogSyncArgs,
  update,
} from "../../src/index"
import { createTestStore, MemoryLocalPersistence } from "../utils"

type State = { items: string[] }

it("commits after a restore from disk without asking for the head again", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const persistence = new MemoryLocalPersistence()
  const syncs: StateSyncLogSyncArgs[] = []
  const commits: StateSyncLogCommitArgs[] = []
  const open = () => {
    const inner = storeDoc.createConnection()
    return StateSyncLogDoc.load<State>({
      connection: {
        ...inner,
        sync: (args) => {
          syncs.push(args)
          return inner.sync(args)
        },
        commit: (args) => {
          commits.push(args)
          return inner.commit(args)
        },
      },
      persistence,
      autoCommit: false,
    })
  }
  const add = (doc: StateSyncLogDoc<State>, item: string) =>
    update(() => {
      draft(doc).items.push(item)
    })

  const first = await open()
  add(first, "a")
  await first.whenSynced()
  await first.commit()
  await first.whenPersisted()
  first.dispose()
  const [genesis] = commits

  // the state comes from the disk: what the head is made of has to come from there too
  syncs.length = 0
  commits.length = 0
  const second = await open()
  add(second, "b")
  await second.whenSynced()
  await second.commit()
  expect(syncs.map(({ at }) => at)).not.toContain("head")
  expect(commits).toHaveLength(1)
  // the chunks only the head before used are let go of: its keys were worked out
  expect(commits[0].drop.length).toBeGreaterThan(0)
  expect(commits[0].drop.every((key) => genesis.keep.includes(key))).toBe(true)
  expect(((await storeDoc.readCommittedState()).state as State).items).toEqual(["a", "b"])
  second.dispose()
})
