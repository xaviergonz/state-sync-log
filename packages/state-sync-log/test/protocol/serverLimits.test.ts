import { describe, expect, it } from "vitest"
import { decodeFrame } from "../../src/encoding/frame"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogError,
  type StateSyncLogStop,
  StateSyncLogStore,
  update,
} from "../../src/index"
import type { StateSyncLogMessageChannel } from "../../src/protocol/channel"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { decodeMessage, encodeProtocolFrame, PROTOCOL } from "../../src/protocol/wire"
import {
  appendArgs,
  codeOf,
  createTestStore,
  headOf,
  loadDoc,
  readLog,
  recordStops,
  settle,
  writeHistoryOf,
  writerOf,
} from "../utils"

type Listener = (message: Uint8Array) => void

/** A frame as it is on the wire, with whatever header. */
function rawFrame(header: unknown, ...parts: Uint8Array[]): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(header))
  const frame = new Uint8Array(4 + text.length + parts.reduce((sum, part) => sum + part.length, 0))
  new DataView(frame.buffer).setUint32(0, text.length)
  frame.set(text, 4)
  let offset = 4 + text.length
  for (const part of parts) {
    frame.set(part, offset)
    offset += part.length
  }
  return frame
}

function link() {
  const toServer = new Set<Listener>()
  const toClient = new Set<Listener>()
  const state = { unsentBytes: 0 }
  const end = (own: Set<Listener>, peer: Set<Listener>): StateSyncLogMessageChannel => ({
    send(message) {
      queueMicrotask(() => {
        for (const listener of [...peer]) listener(message)
      })
    },
    onMessage(listener) {
      own.add(listener)
      return () => {
        own.delete(listener)
      }
    },
  })
  const server = end(toServer, toClient)
  Object.defineProperty(server, "unsentBytes", { get: () => state.unsentBytes })
  return { client: end(toClient, toServer), server, state }
}

describe("what the server takes from a client that is not this library", () => {
  it("caps the entries of an append, the entries of a read, and the key and size of a blob", async () => {
    const store = new StateSyncLogStore({ maxEntryBytes: 16 })
    store.dispose()
    const storeDoc = await store.createDoc({ initialState: {} })
    const connection = storeDoc.createConnection()
    const history = await writeHistoryOf(storeDoc)
    const put = (key: string, bytes: Uint8Array) =>
      connection.putBlobs({ ...history, blobs: [{ key, bytes }] })
    const entry = new Uint8Array([1])

    expect(
      await codeOf(
        connection.append(
          await appendArgs(
            store,
            Array.from({ length: 1001 }, () => entry)
          )
        )
      )
    ).toBe("tooLarge")
    await connection.append(
      await appendArgs(
        store,
        Array.from({ length: 1000 }, () => entry)
      )
    )
    await connection.append(
      await appendArgs(
        store,
        Array.from({ length: 500 }, () => entry)
      )
    )
    // a limit above the most it gives is not an error: it gives the most
    expect(await readLog(connection, 0, 1_000_000)).toMatchObject({ entries: { length: 1000 } })
    expect(await readLog(connection, 1000, 1_000_000)).toMatchObject({
      entries: { length: 500 },
    })

    expect(await codeOf(put("k".repeat(257), entry))).toBe("invalidValue")
    expect(await codeOf(connection.getBlobs(["k".repeat(257)]))).toBe("invalidValue")
    await put("k".repeat(256), entry)
    expect(await codeOf(put("big", new Uint8Array(8 * 1024 * 1024 + 1)))).toBe("tooLarge")
    await put("large", new Uint8Array(8 * 1024 * 1024))
    const head = await headOf(connection)
    expect(
      await codeOf(
        connection.commit({
          ...(await writerOf(store)),
          expectedHeadVersion: head?.headVersion ?? 0,
          root: head?.root ?? "",
          through: 0,
          keep: ["k".repeat(257)],
          drop: [],
        })
      )
    ).toBe("invalidValue")
  })

  it("takes a blob of two entries of the largest size, when that is more", async () => {
    const maxEntryBytes = 6 * 1024 * 1024
    const store = new StateSyncLogStore({ maxEntryBytes })
    store.dispose()
    const storeDoc = await store.createDoc({ initialState: {} })
    const connection = storeDoc.createConnection()
    const history = await writeHistoryOf(storeDoc)
    const put = (key: string, bytes: Uint8Array) =>
      connection.putBlobs({ ...history, blobs: [{ key, bytes }] })
    await put("a", new Uint8Array(2 * maxEntryBytes))
    expect(await codeOf(put("b", new Uint8Array(2 * maxEntryBytes + 1)))).toBe("tooLarge")
  })

  it("does not take one part of a frame for several values", () => {
    const part = new Uint8Array([7, 7, 7])
    const twice = rawFrame(
      { v: PROTOCOL, p: [3], m: [0, 5, "d", "append", [[{ $b: 0 }, { $b: 0 }]]] },
      part
    )
    expect(() => decodeFrame(twice)).toThrow()
    expect(decodeMessage(twice)).toEqual({ type: "invalid", id: 5 })
    // the same bytes sent twice are two parts
    const sent = encodeProtocolFrame([0, 5, "d", "append", [[part, part]]])
    expect(decodeMessage(sent)).toMatchObject({ type: "request", args: [[part, part]] })
  })

  it("stops a document whose commit the store will not take", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<{ n: number }>({ initialState: { n: 0 } })
    const inner = storeDoc.createConnection()
    let putBlobs = 0
    const connection: StateSyncLogConnection = {
      ...inner,
      putBlobs: () => {
        putBlobs++
        return Promise.reject(new StateSyncLogError("tooLarge"))
      },
    }
    const stops: StateSyncLogStop[] = []
    const doc = await loadDoc<{ n: number }>({
      connection,
      autoCommit: { maxEntries: 1, turnDelayMs: { min: 0, max: 0 } },
      whileLoading: (loading) => recordStops(loading, stops),
    })
    update(() => {
      draft(doc).n = 1
    })
    await doc.whenSynced()
    await settle()
    await settle()
    expect(doc.getStatus().stopped?.reason).toBe("refused")
    expect(stops).toMatchObject([{ reason: "refused" }])
    // and not tried again and again
    const tried = putBlobs
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(putBlobs).toBe(tried)
    doc.dispose()
  })

  describe("over a channel", () => {
    async function setup() {
      const store = new StateSyncLogStore()
      store.dispose()
      const storeDoc = await store.createDoc({ initialState: {} })
      const { client, server, state } = link()
      const opened: string[] = []
      const gates: (() => void)[] = []
      let held = false
      const channelServer = new StateSyncLogProtocolServer({
        channel: server,
        store,
        access: async (docId) => {
          opened.push(docId)
          if (held) await new Promise<void>((resolve) => gates.push(resolve))
          return {}
        },
      })
      const channelClient = new StateSyncLogProtocolClient({ channel: client })
      return {
        store,
        storeDoc,
        state,
        opened,
        channelServer,
        channelClient,
        hold: () => {
          held = true
        },
        release: () => {
          held = false
          for (const open of gates.splice(0)) open()
        },
      }
    }

    it("serves a limited number of documents at a time to one client", async () => {
      const { store, channelClient, opened, channelServer } = await setup()
      const unsubscribes: (() => void)[] = []
      for (let i = 0; i < 1000; i++) {
        unsubscribes.push(channelClient.createConnection(`doc-${i}`).subscribe(() => {}))
      }
      await settle()
      expect(opened).toHaveLength(1000)
      // 1000 are in use: there is no room for another until the client is done with one. No call
      // is answered "tooLarge" for that: a write answered so would stop the document
      const write = await appendArgs(store, [new Uint8Array([1])])
      const { generation, incarnation, version } = write
      const history = { generation, incarnation }
      const callsOf = (docId: string) => {
        const connection = channelClient.createConnection(docId)
        const commit = { expectedHeadVersion: 1, root: "k", through: 0, keep: [], drop: [] }
        return Promise.all(
          [
            connection.sync({ version, write: false, at: "head", limit: 1, clients: [] }),
            connection.getBlobs(["k"]),
            connection.append(write),
            connection.commit({ ...history, version, ...commit }),
            connection.putBlobs({ ...history, blobs: [] }),
            connection.touchBlobs({ ...history, keys: ["k"] }),
          ].map(codeOf)
        )
      }
      expect(await callsOf("doc-1000")).toEqual(Array(6).fill("unavailable"))
      // an id that is too long never fits
      expect(await callsOf("x".repeat(1025))).toEqual(Array(6).fill("tooLarge"))
      // one it serves already is still served. The documents are not there: a read of their
      // blobs is refused for that, and not for room
      expect(await codeOf(channelClient.createConnection("doc-5").getBlobs(["k"]))).toBe(
        "historyMismatch"
      )
      // the client is done with one: its place is free
      unsubscribes[7]()
      await settle()
      expect(await codeOf(channelClient.createConnection("doc-1000").getBlobs(["k"]))).toBe(
        "historyMismatch"
      )
      expect(await codeOf(channelClient.createConnection("x".repeat(1025)).getBlobs(["k"]))).toBe(
        "tooLarge"
      )
      channelServer.dispose()
    })

    it("counts the documents a client subscribes to and is not served toward the limit", async () => {
      const store = new StateSyncLogStore()
      store.dispose()
      const storeDoc = await store.createDoc({ initialState: {} })
      const { client, server } = link()
      const channelServer = new StateSyncLogProtocolServer({
        channel: server,
        store,
        access: (docId) => {
          if (docId.startsWith("refused-")) {
            throw new StateSyncLogError("unauthorized")
          }
          return {}
        },
      })
      const channelClient = new StateSyncLogProtocolClient({ channel: client, heartbeatMs: 0 })
      for (let i = 0; i < 1000; i++) {
        channelClient.createConnection(`refused-${i}`).subscribe(() => {})
      }
      await settle()

      // no room for another, as when 1000 are served: its subscriber is told that the pushes
      // will not come, and none does
      const pushes: unknown[] = []
      channelClient.createConnection(storeDoc.docId).subscribe((push) => pushes.push(push))
      await settle()
      await storeDoc.createConnection().append(await appendArgs(store, [new Uint8Array([1])]))
      await settle()
      expect(pushes).toEqual([{ kind: "disconnected" }])
      channelServer.dispose()
      channelClient.dispose()
    })

    it("lets go of a document that was only called once its calls are answered", async () => {
      const { store, channelClient, opened, channelServer } = await setup()
      for (let i = 0; i < 1001; i++) {
        await store.createDoc({ docId: `doc-${i}`, initialState: {} })
      }
      const codes: string[] = []
      for (let from = 0; from < 1001; from += 500) {
        const calls: Promise<string>[] = []
        for (let i = from; i < Math.min(from + 500, 1001); i++) {
          calls.push(codeOf(channelClient.createConnection(`doc-${i}`).getBlobs(["k"])))
        }
        codes.push(...(await Promise.all(calls)))
      }
      expect(new Set(codes)).toEqual(new Set(["no error"]))
      expect(opened).toHaveLength(1001)
      // none was kept: more than the channel may have in use at a time were called, and the
      // next call of one of them asks `access` again
      expect(await codeOf(channelClient.createConnection("doc-999").getBlobs(["k"]))).toBe(
        "no error"
      )
      expect(opened).toHaveLength(1002)
      channelServer.dispose()
    })

    it("refuses more calls than it can have waiting, and takes them again later", async () => {
      const { channelClient, storeDoc, hold, release, channelServer } = await setup()
      hold()
      const connection = channelClient.createConnection(storeDoc.docId)
      const calls = Array.from({ length: 1001 }, () => codeOf(headOf(connection)))
      await settle()
      release()
      const codes = await Promise.all(calls)
      expect(codes.filter((code) => code === "no error")).toHaveLength(1000)
      expect(codes.filter((code) => code === "unavailable")).toHaveLength(1)
      expect(await codeOf(headOf(connection))).toBe("no error")
      channelServer.dispose()
    })

    it("answers no more calls of a client that reads none of the answers", async () => {
      const { channelClient, storeDoc, state, channelServer } = await setup()
      const connection = channelClient.createConnection(storeDoc.docId)
      // above the cap of the pushes, as while one large answer is on its way: still answered
      state.unsentBytes = 2 * 1024 * 1024
      expect(await codeOf(headOf(connection))).toBe("no error")
      state.unsentBytes = 64 * 1024 * 1024 + 1
      expect(await codeOf(headOf(connection))).toBe("unavailable")
      state.unsentBytes = 0
      expect(await codeOf(headOf(connection))).toBe("no error")
      channelServer.dispose()
    })
  })
})
