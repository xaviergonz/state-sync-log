import { describe, expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { decodeMessage, encodeMessage } from "../../src/protocol/wire"
import { appendArgs, handTx, readLog } from "../utils"

describe("head pushes to a subscriber over the cap", () => {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  const makeStore = () => new StateSyncLogStore({ now: () => 1000 })
  const load = (connection: StateSyncLogConnection) =>
    StateSyncLogDoc.load<{ n: number }>({ connection, autoCommit: false })

  it("a subscriber whose queue is over the cap is not sent a message per commit", async () => {
    const store = makeStore()
    const doc = await store.createDoc({ docId: "board", initialState: { n: 0 } })
    const writer = await load(doc.createConnection())
    const initial = 1024 * 1024 + 1
    let bytes = initial
    let heads = 0
    let receive!: (bytes: Uint8Array) => void
    const server = new StateSyncLogProtocolServer({
      store,
      channel: {
        get unsentBytes() {
          return bytes
        },
        send(frame) {
          bytes += frame.length
          const msg = decodeMessage(frame)
          if (msg?.type === "push" && msg.push.kind === "head") {
            heads++
          }
        },
        onMessage(fn) {
          receive = fn
          return () => {}
        },
      },
    })
    receive(encodeMessage({ type: "subscribe", docId: "board", attempt: 1 }))
    await tick()
    for (let n = 1; n <= 100; n++) {
      update(() => {
        draft(writer).n = n
      })
      await writer.whenSynced()
      await writer.commit({ force: true })
    }
    // the queue never drained: nothing more should have been put in it
    expect(heads).toBe(0)
    expect(bytes).toBe(initial)
    writer.dispose()
    server.dispose()
    store.dispose()
  })
})

describe("`behind` pushes to a subscriber over the cap", () => {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  const edit = (n: number) =>
    handTx({
      client: `writer-${n}`,
      seq: 1,
      ver: 1,
      ops: [{ kind: "set", path: [], key: "n", value: n }],
    })

  it("a subscriber whose queue is over the cap is not sent a `behind` per lost append", async () => {
    const store = new StateSyncLogStore({ now: () => 1000 })
    const doc = await store.createDoc({ docId: "board", initialState: { n: 0 } })
    const initial = 1024 * 1024 + 1
    let bytes = initial
    let behinds = 0
    let receive!: (bytes: Uint8Array) => void
    const server = new StateSyncLogProtocolServer({
      store,
      channel: {
        get unsentBytes() {
          return bytes
        },
        send(frame) {
          bytes += frame.length
          const msg = decodeMessage(frame)
          if (msg?.type === "push" && msg.push.kind === "behind") {
            behinds++
          }
        },
        onMessage(fn) {
          receive = fn
          return () => {}
        },
      },
    })
    receive(encodeMessage({ type: "subscribe", docId: "board", attempt: 1 }))
    await tick()
    // every append is written, and its answer is lost
    const append = store.storage.append.bind(store.storage)
    store.storage.append = async (...args) => {
      await append(...args)
      throw new Error("database reply lost")
    }
    const writer = doc.createConnection()
    for (let n = 1; n <= 100; n++) {
      await expect(writer.append(await appendArgs(store, [edit(n)]))).rejects.toThrow(
        "database reply lost"
      )
      // the writer reads again, as a document does when it retries: the others are told
      await readLog(writer, n - 1, 10)
      await tick()
    }
    // the queue never drained: nothing more should have been put in it
    expect(behinds).toBe(0)
    expect(bytes).toBe(initial)
    server.dispose()
    store.dispose()
  })
})
