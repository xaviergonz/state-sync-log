import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, flakyConnection, MemoryLocalPersistence, settle } from "../utils"

it("applies an edit made during an expiry hook exactly once across two tabs", async () => {
  type State = { items: string[]; tick: number }
  const { store, clock } = createTestStore(10)
  const sd = await store.createDoc({ initialState: { items: [], tick: 0 } })
  const persistence = new MemoryLocalPersistence()
  const options = { autoCommit: false as const, persistence }
  const a = flakyConnection(sd)
  const b = flakyConnection(sd)
  let release!: () => void
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered!: () => void
  const inHook = new Promise<void>((resolve) => {
    entered = resolve
  })
  const writer = await StateSyncLogDoc.load<State>({
    ...options,
    connection: a,
    beforeDiscardLocalChanges: () => {
      entered()
      void paused
    },
  })
  a.setOnline(false)
  update(() => {
    draft(writer).items.push("expired")
  })
  await writer.whenPersisted()
  b.setOnline(false)
  const second = await StateSyncLogDoc.load<State>({ ...options, connection: b })
  const clockWriter = await StateSyncLogDoc.load<State>({
    connection: sd.createConnection(),
    autoCommit: false,
  })
  clock.now += 20
  update(() => {
    draft(clockWriter).tick++
  })
  await clockWriter.whenSynced()
  // the store forgets that session: what was written before it wrote, by one the store does
  // not know, cannot be told from what is in the log already
  clock.now += 20
  await clockWriter.commit()
  clockWriter.dispose()

  a.setOnline(true)
  await inHook
  update(() => {
    draft(writer).items.push("keep")
  })
  await writer.whenPersisted()
  b.setOnline(true)
  await second.whenSynced()
  await second.whenPersisted()
  second.dispose()
  // This tab inherited only the expired edit. Its reload now inherits the later edit.
  const reopened = await StateSyncLogDoc.load<State>({ ...options, connection: b })
  try {
    await reopened.whenSynced()
    release()
    await writer.whenSynced()
    await settle()
    expect(reopened.getSyncedState().items).toEqual(["keep"])
  } finally {
    release()
    writer.dispose()
    reopened.dispose()
  }
})
