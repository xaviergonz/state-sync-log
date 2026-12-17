import { expect, it } from "vitest"
import { check, draft, failValidation, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, settle } from "../utils"

it("decides an own-property rule identically before and after bootstrap", async () => {
  type State = { active: boolean; title: string; archived?: boolean }
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: { active: true, title: "" } })
  const open = () =>
    StateSyncLogDoc.load<State>({
      connection: sd.createConnection(),
      autoCommit: false,
      validate: (state) => {
        if (state.active && Object.hasOwn(state, "archived")) failValidation()
      },
    })
  const writer = await open()
  update(() => {
    draft(writer).title = "notes"
  })
  await writer.whenSynced()
  await writer.commit()
  await settle()
  const reader = await open()
  try {
    // Either the local guard rejects, or both clients must agree after replay.
    if (
      check(() => {
        draft(writer).archived = true
      }) === null
    ) {
      update(() => {
        draft(writer).archived = true
      })
      await writer.whenSynced()
    }
    expect(reader.getSyncedState()).toEqual({ active: true, title: "notes" })
    expect(writer.getSyncedState()).toEqual(reader.getSyncedState())
  } finally {
    writer.dispose()
    reader.dispose()
  }
})
