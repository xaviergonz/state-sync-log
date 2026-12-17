import { EventEmitter } from "node:events"
import { expect, it } from "vitest"
import { type StateSyncLogConnection, StateSyncLogDoc, StateSyncLogStore } from "../../src/index"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { appendArgs, handTx } from "../utils"

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const makeStore = () => new StateSyncLogStore({ now: () => 1000 })
const load = (connection: StateSyncLogConnection) =>
  StateSyncLogDoc.load<{ n: number }>({ connection, autoCommit: false })
const edit = (n: number) =>
  handTx({
    client: `writer-${n}`,
    seq: 1,
    ver: 1,
    ops: [{ kind: "set", path: [], key: "n", value: n }],
  })

function channel(input: EventEmitter, output: EventEmitter) {
  return {
    send: (bytes: Uint8Array) => queueMicrotask(() => output.emit("data", bytes)),
    onMessage(fn: (bytes: Uint8Array) => void) {
      input.on("data", fn)
      return () => {
        input.off("data", fn)
      }
    },
  }
}

it("a reader on the channel learns of an append answered late, whatever the number of timeouts", async () => {
  const store = makeStore()
  const a = new EventEmitter()
  const b = new EventEmitter()
  a.setMaxListeners(0)
  b.setMaxListeners(0)
  const server = new StateSyncLogProtocolServer({
    channel: channel(a, b),
    store,
  })
  const client = new StateSyncLogProtocolClient({ channel: channel(b, a), callTimeoutMs: 100 })
  const writers: StateSyncLogConnection[] = []
  for (let i = 0; i <= 256; i++) {
    const doc = await store.createDoc({ docId: String(i), initialState: { n: 0 } })
    const c = client.createConnection(doc.docId)
    await c.sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
    writers.push(c)
  }
  const reader = await load(client.createConnection("0"))
  const gate = Promise.withResolvers<void>()
  const append = store.storage.append.bind(store.storage)
  store.storage.append = async (...args) => {
    await gate.promise
    return append(...args)
  }

  // 257 appends, one per document, all time out before the storage writes
  const args = await Promise.all(writers.map((c) => appendArgs(store.doc(c.docId), [edit(1)])))
  const results = await Promise.allSettled(writers.map((c, i) => c.append(args[i])))
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(257)
  await tick()
  await reader.whenSynced()
  gate.resolve()
  for (let i = 0; i < 20; i++) {
    await tick()
  }

  const fresh = await load(store.doc("0").createConnection())
  await Promise.all([reader.whenSynced(), fresh.whenSynced()])
  expect(fresh.getSyncedState().n).toBe(1)
  expect(reader.getSyncedState().n).toBe(1)
  reader.dispose()
  fresh.dispose()
  server.dispose()
  store.dispose()
})
