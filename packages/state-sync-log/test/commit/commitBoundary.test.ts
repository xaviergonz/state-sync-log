import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, update } from "../../src/index"
import { createTestStore, headOf, settle } from "../utils"

it("completes a save once a head covers every edit emitted up to its call", async () => {
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: { n: 0 } })
  const options = { autoCommit: false as const }
  const conn = sd.createConnection()
  const writer = await StateSyncLogDoc.load<{ n: number }>({ ...options, connection: conn })
  const peer = await StateSyncLogDoc.load({ ...options, connection: sd.createConnection() })
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const append = conn.append
  let next = 0
  conn.append = async (entries) => {
    await gates[next++].promise
    return append(entries)
  }
  update(() => {
    draft(writer).n = 1
  })
  let saved = false
  const save = writer.commit().then(() => {
    saved = true
  })
  update(() => {
    draft(writer).n = 2
  })
  try {
    gates[0].resolve()
    await settle()
    await peer.commit()
    await settle()
    expect((await headOf(conn))?.through).toBe(1)
    expect(saved).toBe(true)
  } finally {
    gates[1].resolve()
    await save
    writer.dispose()
    peer.dispose()
  }
})
