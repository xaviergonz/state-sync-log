import { expect, it } from "vitest"
import { StateSyncLogDoc } from "../../src/index"
import { createTestStore } from "../utils"

it("replays a stale expect against a JSON object with its own valueOf field", async () => {
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: { field: { label: "date" } } })
  const options = { autoCommit: false as const }
  const delayed = sd.createConnection()
  const append = delayed.append
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let landed!: Promise<unknown>
  delayed.append = (entries) => {
    const call = gate.then(() => append(entries))
    landed = call
    return call
  }
  const first = await StateSyncLogDoc.load({ ...options, connection: delayed })
  first.emit([{ kind: "expect", path: ["field"], value: { label: "date" } }])
  first.dispose() // the submitted append is still in flight
  const second = await StateSyncLogDoc.load({ ...options, connection: sd.createConnection() })
  second.emit([{ kind: "set", path: ["field"], key: "valueOf", value: "display" }])
  await second.whenSynced()
  second.dispose()
  release()
  await landed

  const fresh = await StateSyncLogDoc.load({ ...options, connection: sd.createConnection() })
  try {
    expect(fresh.getSyncedState()).toEqual({ field: { label: "date", valueOf: "display" } })
  } finally {
    fresh.dispose()
  }
})
