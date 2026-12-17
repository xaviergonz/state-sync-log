import { expect, it } from "vitest"
import { StateSyncLogDoc } from "../../src/index"
import { createTestStore, flakyConnection, settle } from "../utils"

it("reuses a former array root when it becomes one group inside a larger array", async () => {
  const { store } = createTestStore()
  const rows = Array.from({ length: 12_000 }, (_, i) => i)
  // For the pinned codec, the first internal group ends at element 997.
  const sd = await store.createDoc({ initialState: { rows: rows.slice(0, 997) } })
  const options = { autoCommit: false as const }
  const link = flakyConnection(sd)
  const reader = await StateSyncLogDoc.load<{ rows: number[] }>({ ...options, connection: link })
  const writer = await StateSyncLogDoc.load({ ...options, connection: sd.createConnection() })
  try {
    link.setOnline(false)
    writer.emit([
      { kind: "splice", path: ["rows"], index: "end", deleteCount: 0, inserts: rows.slice(997) },
    ])
    await writer.commit()
    expect((await sd.readCommittedState()).state).toEqual({ rows })
    link.setOnline(true)
    await settle()
    reader.resync()
    await settle()
    expect(reader.getSyncedState().rows.length).toBe(rows.length)
  } finally {
    writer.dispose()
    reader.dispose()
  }
})
