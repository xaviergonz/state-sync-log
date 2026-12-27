import { afterEach, describe, expect, it, vi } from "vitest"
import { decodeFrame } from "../../src/encoding/frame"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  type StateSyncLogPush,
  StateSyncLogStore,
  update,
} from "../../src/index"
import {
  StateSyncLogProtocolClient,
  StateSyncLogProtocolServer,
  type StateSyncLogProtocolServerOptions,
} from "../../src/protocol"
import {
  decodeMessage,
  encodeMessage,
  encodeProtocolFrame,
  PROTOCOL,
} from "../../src/protocol/wire"
import { appendArgs, codeOf, headOf, readLog, storedHead, writeHistoryOf, writerOf } from "../utils"
import { sentMessages, type TestChannel } from "./testLink"

const bytes = (...values: number[]) => new Uint8Array(values)

async function flush(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve()
}

/** Two channels joined in memory. Messages arrive in a later microtask. */
function createLink(options: { withUnsentBytes?: boolean } = {}) {
  const link = {
    up: true,
    throwOnSend: false,
    serverUnsentBytes: 0,
    client: undefined as unknown as TestChannel,
    server: undefined as unknown as TestChannel,
  }

  function createEnd(peer: () => TestChannel): TestChannel {
    const listeners = new Set<(message: Uint8Array) => void>()
    const sent: Uint8Array[] = []
    return {
      sent,
      send(message) {
        if (link.throwOnSend) throw new Error("link down")
        if (!link.up) return
        sent.push(message)
        queueMicrotask(() => peer().receive(message))
      },
      onMessage(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      receive(message) {
        for (const listener of [...listeners]) listener(message)
      },
    }
  }

  link.client = createEnd(() => link.server)
  link.server = createEnd(() => link.client)
  if (options.withUnsentBytes)
    Object.defineProperty(link.server, "unsentBytes", { get: () => link.serverUnsentBytes })
  return link
}

async function setup(
  options: {
    permissions?: { readOnly?: boolean }
    withUnsentBytes?: boolean
    maxUnsentBytes?: number
    initialState?: "open" | "connecting" | "closed"
    callTimeoutMs?: number
  } = {}
) {
  const store = new StateSyncLogStore()
  // these tests count timers: not the one of the store
  store.dispose()
  const storeDoc = await store.createDoc({ initialState: {} })
  const link = createLink(options)
  const opened: string[] = []
  const stop = new StateSyncLogProtocolServer({
    channel: link.server,
    store,
    access: (docId) => {
      opened.push(docId)
      return options.permissions ?? {}
    },
    maxUnsentBytes: options.maxUnsentBytes,
  })
  const clientLink = new StateSyncLogProtocolClient({
    channel: link.client,
    initialState: options.initialState,
    callTimeoutMs: options.callTimeoutMs,
    // these tests count timers: not the one that looks for lost pushes
    heartbeatMs: 0,
  })
  const connection = clientLink.createConnection(storeDoc.docId)
  const pushes: StateSyncLogPush[] = []
  connection.subscribe((push) => pushes.push(push))
  await flush() // the subscription has reached the server
  return { store, storeDoc, link, stop, clientLink, connection, pushes, opened }
}

/**
 * A store whose documents are served through the connections `connect` makes, under the
 * incarnation `incarnation` (null: no document), for servers of connections that are not of a
 * store.
 */
const connectionsOf = (
  connect: (docId: string) => StateSyncLogConnection,
  incarnation: string | null = null
): StateSyncLogProtocolServerOptions["store"] => ({
  incarnationOf: async () => incarnation,
  doc: (docId) => ({ createConnection: () => connect(docId) }),
})

/** A client link served from `store` with the rights `access` gives, with nothing subscribed. */
function serve(
  store: StateSyncLogProtocolServerOptions["store"],
  access?: StateSyncLogProtocolServerOptions["access"]
) {
  const link = createLink()
  const stop = new StateSyncLogProtocolServer({ channel: link.server, store, access })
  const clientLink = new StateSyncLogProtocolClient({ channel: link.client })
  return { link, stop, clientLink }
}

function recordPushes(connection: StateSyncLogConnection) {
  const pushes: StateSyncLogPush[] = []
  const unsubscribe = connection.subscribe((push) => pushes.push(push))
  return { pushes, unsubscribe }
}

const pushKinds = (pushes: StateSyncLogPush[]) => pushes.map((push) => push.kind)

const isPush = (message: ReturnType<typeof decodeMessage>) => message?.type === "push"

afterEach(() => {
  vi.useRealTimers()
})

describe("protocol wire format", () => {
  it("round-trips a payload with binary parts", () => {
    const payload = {
      text: "añ€",
      list: [1, null, true, bytes(1, 2, 3)],
      nested: { empty: bytes(), more: bytes(255, 0) },
    }
    const frame = encodeProtocolFrame(payload)
    expect(decodeFrame(frame)).toEqual(payload)
  })

  it("gives parts that do not alias the frame", () => {
    const frame = encodeProtocolFrame([bytes(1, 2, 3)])
    const [part] = decodeFrame(frame) as [Uint8Array]
    frame.fill(0)
    expect([...part]).toEqual([1, 2, 3])
  })

  it("decodes a frame that is a view into a larger buffer", () => {
    const frame = encodeProtocolFrame({ a: bytes(4, 5) })
    const padded = new Uint8Array(frame.length + 10)
    padded.set(frame, 5)
    expect(decodeFrame(padded.subarray(5, 5 + frame.length))).toEqual({ a: bytes(4, 5) })
  })

  it("refuses malformed frames", () => {
    const frame = encodeProtocolFrame({ a: bytes(1, 2, 3) })
    expect(() => decodeFrame(bytes(0, 0))).toThrow()
    expect(() => decodeFrame(bytes(0, 0, 0, 9, 1))).toThrow()
    expect(() => decodeFrame(frame.subarray(0, frame.length - 1))).toThrow()
    expect(() => decodeFrame(new Uint8Array([...frame, 0]))).toThrow()
    expect(() => decodeFrame(rawFrame({ p: [], m: { $b: 0 } }))).toThrow()
    expect(() => decodeFrame(rawFrame({ p: [-1], m: 1 }))).toThrow()
    expect(() => decodeFrame(rawFrame("nope"))).toThrow()
  })

  it("round-trips every kind of message", () => {
    const messages: Parameters<typeof encodeMessage>[0][] = [
      {
        type: "request",
        id: 1,
        docId: "d",
        method: "append",
        args: [
          {
            version: 3,
            generation: "g",
            incarnation: "k",
            client: "c",
            firstSeq: 4,
            baseIndex: 9,
            entries: [bytes(1), bytes(2, 3)],
          },
        ],
      },
      { type: "request", id: 8, docId: "d", method: "getBlobs", args: [[]] },
      { type: "ping" },
      { type: "pong", pushCount: 0 },
      {
        type: "result",
        id: 2,
        value: { receipt: { seq: 5, index: 1 }, sweptIndex: 0, headVersion: 1 },
      },
      // an append that takes nothing is answered as one that takes them
      {
        type: "result",
        id: 9,
        value: { receipt: { seq: 2, index: 7 }, sweptIndex: 3, headVersion: 1 },
      },
      { type: "result", id: 10, value: { receipt: null, sweptIndex: 12, headVersion: 1 } },
      { type: "result", id: 3, value: undefined },
      { type: "result", id: 4, value: null },
      { type: "error", id: 5, code: "notFound", message: undefined },
      { type: "error", id: 6, code: "invalidValue", message: "why" },
      // what a refusal says of what the client is missing
      { type: "error", id: 11, code: "tooLarge", message: undefined, maxEntryBytes: 1024 },
      {
        type: "error",
        id: 12,
        code: "historyMismatch",
        message: undefined,
        history: { generation: "g", incarnation: null },
      },
      {
        type: "error",
        id: 13,
        code: "historyMismatch",
        message: "other",
        history: { generation: "g", incarnation: "i" },
      },
      {
        type: "push",
        docId: "d",
        push: {
          kind: "entries",
          entries: [{ index: 1, client: "c", seq: 4, bytes: bytes(9) }],
          headVersion: 1,
          incarnation: "i",
        },
      },
      { type: "push", docId: "", push: { kind: "behind" } },
      { type: "subscribe", docId: "d", attempt: 3 },
      { type: "unsubscribe", docId: "d" },
      { type: "refused", docId: "d", attempt: 3, code: "tooLarge", message: undefined },
      { type: "refused", docId: "d", attempt: 4, code: "unavailable", message: "full" },
    ]
    for (const message of messages) {
      expect(decodeMessage(encodeMessage(message))).toEqual(message)
    }
  })

  it("ignores what is not a message", () => {
    expect(decodeMessage(bytes(1, 2, 3))).toBeUndefined()
    expect(decodeMessage("text")).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame({ some: "object" }))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([9, 1]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([0, "id", "d", "getBlobs", [[]]]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([1, -1, 1]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([2, 1, 5]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([3, "d", { kind: "other" }]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([3, "d", { kind: "entries" }]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([3, { kind: "behind" }]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([3, 1, { kind: "behind" }]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([4]))).toBeUndefined()
    // a subscribe says which attempt it is, and a refusal which one it is of
    expect(decodeMessage(encodeProtocolFrame([4, "d"]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([9, "d", 1]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([9, "d", "1", "tooLarge"]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([5, 1]))).toBeUndefined()
  })

  it("carries where the entries of an append are, without them", () => {
    const echo = {
      type: "echo",
      docId: "d",
      id: 3,
      firstIndex: 12,
      headVersion: 2,
      skipped: 1,
    } as const
    expect(decodeMessage(encodeMessage(echo))).toEqual(echo)
    expect(decodeMessage(encodeProtocolFrame([8, "d", 3, 12, 2, 0]))).toEqual({
      ...echo,
      skipped: 0,
    })
    expect(decodeMessage(encodeProtocolFrame([8, "d", 3, 12]))).toBeUndefined()
    // without how many of the call the log had
    expect(decodeMessage(encodeProtocolFrame([8, "d", 3, 12, 2]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([8, "d", 3, 12, 2, -1]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([8, "d", -1, 12, 2, 0]))).toBeUndefined()
    expect(decodeMessage(encodeProtocolFrame([8, 1, 3, 12, 2, 0]))).toBeUndefined()
  })

  it("marks a broken request that has an id as invalid", () => {
    const invalid = { type: "invalid", id: 7 }
    expect(decodeMessage(encodeProtocolFrame([0, 7, "d", 5, []]))).toEqual(invalid)
    expect(decodeMessage(encodeProtocolFrame([0, 7, "d", "read"]))).toEqual(invalid)
    expect(decodeMessage(encodeProtocolFrame([0, 7, 1, "read", []]))).toEqual(invalid)
    expect(decodeMessage(encodeProtocolFrame([0, 7, "read", []]))).toEqual(invalid)
    expect(
      decodeMessage(rawFrame({ v: PROTOCOL, p: [], m: [0, 7, "d", "putBlob", ["k", { $b: 3 }]] }))
    ).toEqual(invalid)
  })
})

describe("protocol protocol version", () => {
  const request = [0, 7, "d", "getBlobs", [[]]]

  it("tells apart a request in another protocol, whatever follows its id", () => {
    for (const v of [0, 1, 2, 99]) {
      const unsupported = { type: "unsupported", id: 7, protocol: v }
      expect(decodeMessage(rawFrame({ v, p: [], m: request }))).toEqual(unsupported)
      expect(decodeMessage(rawFrame({ v, p: [], m: [0, 7, { new: "shape" }] }))).toEqual(
        unsupported
      )
    }
    // a frame with no version is from before there was one
    expect(decodeMessage(rawFrame({ p: [], m: request }))).toMatchObject({ protocol: 0 })
  })

  it("reads an error from another protocol, and nothing else", () => {
    expect(
      decodeMessage(rawFrame({ v: PROTOCOL + 1, p: [], m: [2, 7, "versionRequired"] }))
    ).toEqual({
      type: "error",
      id: 7,
      code: "versionRequired",
      message: undefined,
    })
    expect(decodeMessage(rawFrame({ v: PROTOCOL + 1, p: [], m: [1, 7, "value"] }))).toBeUndefined()
    expect(
      decodeMessage(rawFrame({ v: PROTOCOL + 1, p: [], m: [3, "d", { kind: "behind" }] }))
    ).toBeUndefined()
    expect(decodeMessage(rawFrame({ v: PROTOCOL + 1, p: [], m: [4, "d"] }))).toBeUndefined()
  })

  it("answers an older client that it has to update, and a newer one that it has to wait", async () => {
    const { link, opened } = await setup()
    opened.length = 0
    link.client.sent.length = 0
    link.server.sent.length = 0

    link.server.receive(rawFrame({ v: 0, p: [], m: [0, 7, "other", "getBlobs", [[]]] }))
    link.server.receive(rawFrame({ v: PROTOCOL + 1, p: [], m: [0, 8, "other", "getBlobs", [[]]] }))
    link.server.receive(rawFrame({ v: PROTOCOL + 1, p: [], m: [4, "other"] }))
    await flush()

    expect(sentMessages(link.server)).toEqual([
      { type: "error", id: 7, code: "versionRequired", message: undefined },
      {
        type: "error",
        id: 8,
        code: "unavailable",
        message: "the server is older than this client",
      },
    ])
    // nothing of it reached the documents
    expect(opened).toEqual([])
  })

  it("fails the calls of a client whose server asks it to update", async () => {
    const link = createLink()
    const client = new StateSyncLogProtocolClient({ channel: link.client })
    link.server.onMessage((message) => {
      const request = decodeMessage(message)
      if (request?.type !== "request") return
      link.server.send(rawFrame({ v: PROTOCOL + 1, p: [], m: [2, request.id, "versionRequired"] }))
    })
    expect(await codeOf(headOf(client.createConnection("doc")))).toBe("versionRequired")
  })
})

/** A frame with that header as it is, and no parts. */
function rawFrame(header: unknown): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header))
  const frame = new Uint8Array(4 + json.length)
  new DataView(frame.buffer).setUint32(0, json.length)
  frame.set(json, 4)
  return frame
}

describe("protocol calls", () => {
  it("appends and reads the same bytes back", async () => {
    const { connection, storeDoc } = await setup()
    const result = await connection.append(
      await appendArgs(storeDoc, [bytes(1, 2, 3), bytes(), bytes(255)], undefined, {
        client: "me",
      })
    )
    expect(result).toEqual({ receipt: { seq: 3, index: 3 }, sweptIndex: 0, headVersion: 1 })

    const read = await readLog(connection, 0, 10)
    expect(read.lastIndex).toBe(3)
    expect(read.entries.map((entry) => entry.index)).toEqual([1, 2, 3])
    expect(read.entries.map((entry) => [...entry.bytes])).toEqual([[1, 2, 3], [], [255]])
    expect(read.entries.map((entry) => [entry.client, entry.seq])).toEqual([
      ["me", 1],
      ["me", 2],
      ["me", 3],
    ])
    // and what the log has of each session that is asked about, in their order
    const { generation, incarnation } = read
    const asked = await connection.sync({
      version: 1,
      write: true,
      at: { generation, incarnation, headVersion: 1, after: 3 },
      clients: ["other", "me"],
      limit: 1,
    })
    expect(asked).toMatchObject({ receipts: [null, { seq: 3, index: 3 }], sweptIndex: 0 })
    for (const entry of read.entries) {
      expect(entry.bytes).toBeInstanceOf(Uint8Array)
    }
  })

  it("gets the head, the same as the direct connection does", async () => {
    const { connection, storeDoc } = await setup()
    const head = await headOf(connection)
    expect(head).toEqual(await headOf(storeDoc.createConnection()))
    expect(head).toMatchObject({
      root: expect.any(String),
      codecId: expect.any(String),
      version: 1,
    })
    expect(head?.headVersion).toBe(1)
  })

  it("puts and gets blobs", async () => {
    const { connection, storeDoc } = await setup()
    const blobs = [{ key: "key", bytes: bytes(5, 6, 7) }]
    const put = { ...(await writeHistoryOf(storeDoc)), blobs }
    expect(await connection.putBlobs(put)).toBeUndefined()
    expect((await connection.getBlobs(["key"]))[0]).toEqual(bytes(5, 6, 7))
    expect((await connection.getBlobs(["other"]))[0]).toBeNull()
  })

  it("renews blobs and says which are missing", async () => {
    const { connection, storeDoc } = await setup()
    const history = await writeHistoryOf(storeDoc)
    await connection.putBlobs({ ...history, blobs: [{ key: "key", bytes: bytes(1) }] })
    expect(await connection.touchBlobs({ ...history, keys: ["other", "key"] })).toEqual({
      missing: ["other"],
      keptForMs: expect.any(Number),
    })
  })

  it("returns the current head when a commit is refused", async () => {
    const { connection, storeDoc } = await setup()
    const current = await storedHead(storeDoc)
    const result = await connection.commit({
      ...(await writerOf(storeDoc)),
      expectedHeadVersion: 99,
      root: current!.root,
      through: 0,
      keep: [],
      drop: [],
    })
    expect(result.ok).toBe(false)
    expect(result.head).toEqual(current)
  })

  it("commits a new head", async () => {
    const { connection, pushes, storeDoc } = await setup()
    const current = await headOf(connection)
    if (!current) throw new Error("expected a head")
    const result = await connection.commit({
      ...(await writerOf(storeDoc)),
      expectedHeadVersion: current.headVersion,
      root: current.root,
      through: 0,
      keep: [],
      drop: [],
    })
    expect(result.ok).toBe(true)
    expect(result.head.headVersion).toBe(current.headVersion + 1)
    expect(result.head.root).toEqual(current.root)
    await flush()
    // the one that committed is pushed its head as everyone else is
    const history = await writeHistoryOf(storeDoc)
    expect(pushes).toEqual([
      { kind: "head", headVersion: current.headVersion + 1, incarnation: history.incarnation },
    ])
  })

  it("matches concurrent calls with their own answers", async () => {
    const { connection, storeDoc } = await setup()
    const history = await writeHistoryOf(storeDoc)
    await connection.putBlobs({ ...history, blobs: [{ key: "a", bytes: bytes(1) }] })
    await connection.putBlobs({ ...history, blobs: [{ key: "b", bytes: bytes(2) }] })
    const [a, b, missing, head] = await Promise.all([
      connection.getBlobs(["a"]).then((blobs) => blobs[0]),
      connection.getBlobs(["b"]).then((blobs) => blobs[0]),
      connection.getBlobs(["c"]).then((blobs) => blobs[0]),
      headOf(connection),
    ])
    expect(a).toEqual(bytes(1))
    expect(b).toEqual(bytes(2))
    expect(missing).toBeNull()
    expect(head?.headVersion).toBe(1)
  })

  it("exposes the doc id", async () => {
    const { connection, storeDoc } = await setup()
    expect(connection.docId).toBe(storeDoc.docId)
  })
})

describe("protocol pushes", () => {
  it("delivers the pushes of the server to the subscribers", async () => {
    const { connection, storeDoc, pushes } = await setup()
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(4, 2)]))
    await flush()
    expect(pushes).toHaveLength(1)
    const [push] = pushes
    if (push.kind !== "entries") throw new Error("expected entries")
    expect(push.headVersion).toBe(1)
    expect(push.entries.map((entry) => [entry.index, [...entry.bytes]])).toEqual([[1, [4, 2]]])

    const { incarnation } = await writeHistoryOf(storeDoc)
    await storeDoc.delete()
    await flush()
    expect(pushes[1]).toEqual({ kind: "deleted", incarnation })
    expect(await codeOf(headOf(connection))).toBe("notFound")
  })

  it("tells the version of the client, and delivers the one the document requires", async () => {
    const { connection, storeDoc, pushes } = await setup()
    const declare = (version: number) => ({
      version,
      write: true,
      at: "head" as const,
      clients: [],
      limit: 1,
    })
    const { generation } = await connection.sync(declare(1))
    expect(await connection.sync(declare(1))).toMatchObject({ kind: "ok", generation })
    const other = storeDoc.createConnection()
    expect(await other.sync(declare(3))).toMatchObject({ kind: "ok", generation })
    await flush()
    const { incarnation } = await writeHistoryOf(storeDoc)
    expect(pushes).toEqual([{ kind: "versionRequired", requiredVersion: 3, incarnation }])
    expect((await storedHead(storeDoc))?.requiredVersion).toBe(3)

    // a write says which version makes it, and one that is older is refused
    expect(await codeOf(connection.append(await appendArgs(storeDoc, [bytes(1)], 1)))).toBe(
      "versionRequired"
    )
    expect(await connection.sync(declare(1))).toEqual({
      kind: "versionRequired",
      requiredVersion: 3,
      ...(await writeHistoryOf(storeDoc)),
    })
    // the newer one reads, and writes once a head of its version is committed
    const opened = await connection.sync(declare(3))
    expect(opened).toMatchObject({ kind: "ok", generation, head: { headVersion: 1, version: 1 } })
    expect(await codeOf(connection.append(await appendArgs(storeDoc, [bytes(1)], 3)))).toBe(
      "unavailable"
    )
    if (opened.kind !== "ok" || !opened.head) {
      throw new Error("expected a head")
    }
    const upgrade = await connection.commit({
      ...(await writerOf(storeDoc, 3)),
      expectedHeadVersion: 1,
      root: opened.head.root,
      through: opened.lastIndex,
      keep: [],
      drop: [],
    })
    expect(upgrade).toMatchObject({
      ok: true,
      head: { headVersion: 2, version: 3, requiredVersion: 3 },
    })
    await connection.append(await appendArgs(storeDoc, [bytes(1)], 3))
    expect(await codeOf(connection.sync(declare(0)))).toBe("invalidValue")
  })

  it("stops delivering to a listener that unsubscribed", async () => {
    const { connection, storeDoc, pushes } = await setup()
    const other: StateSyncLogPush[] = []
    const unsubscribe = connection.subscribe((push) => other.push(push))
    unsubscribe()
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    await flush()
    expect(pushes).toHaveLength(1)
    expect(other).toEqual([])
  })

  it("keeps delivering when a listener throws", async () => {
    const { connection, storeDoc } = await setup()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const received: StateSyncLogPush[] = []
    connection.subscribe(() => {
      throw new Error("listener")
    })
    connection.subscribe((push) => received.push(push))
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    await flush()
    expect(received).toHaveLength(1)
    expect(consoleError).toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it("stops serving", async () => {
    const { connection, storeDoc, pushes, stop, link, clientLink } = await setup()
    stop.dispose()
    stop.dispose()
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    void headOf(connection).catch(() => {})
    await flush()
    expect(pushes).toEqual([])
    expect(link.server.sent).toEqual([])
    clientLink.notifyClose()
  })
})

describe("protocol errors", () => {
  it("keeps the code of a server error", async () => {
    const { connection, storeDoc } = await setup({ permissions: { readOnly: true } })
    expect(await codeOf(connection.append(await appendArgs(storeDoc, [bytes(1)])))).toBe(
      "unauthorized"
    )
    expect((await headOf(connection))?.readOnly).toBe(true)
    expect(
      await codeOf(connection.sync({ version: 0, write: true, at: "head", clients: [], limit: 1 }))
    ).toBe("invalidValue")
  })

  it("keeps the message of a server error", async () => {
    const { connection } = await setup()
    const error = await connection
      .sync({ version: 0, write: true, at: "head", clients: [], limit: 1 })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(StateSyncLogError)
    expect((error as StateSyncLogError).message).toBe("invalid sync")
  })

  it("serves a missing document", async () => {
    const store = new StateSyncLogStore()
    const { clientLink } = serve(store)
    const connection = clientLink.createConnection("missing")
    const answer = await connection.sync({
      version: 1,
      write: true,
      at: "head",
      clients: [],
      limit: 10,
    })
    expect(answer).toEqual({ kind: "notFound", generation: await store.generation() })
  })

  it("hides errors that are not StateSyncLogErrors", async () => {
    const failing: StateSyncLogConnection = {
      docId: "x",
      append() {
        throw new TypeError("secret")
      },
      sync: () => Promise.reject(new StateSyncLogError("tooLarge", "visible")),
      commit: () => Promise.reject("secret"),
      putBlobs: () => Promise.reject(null),
      touchBlobs: () => Promise.reject(null),
      getBlobs: () => Promise.reject(undefined),
      subscribe: () => () => {},
      joinEphemeral: () => ({ show() {}, leave() {} }),
    }
    const { link, clientLink } = serve(connectionsOf(() => failing, "k"))
    const connection = clientLink.createConnection("x")

    for (const call of [
      connection.getBlobs(["k"]),
      connection.append({
        version: 1,
        generation: "g",
        incarnation: "k",
        client: "c",
        firstSeq: 1,
        baseIndex: 0,
        entries: [bytes(1)],
      }),
    ]) {
      const error = await call.catch((e: unknown) => e)
      expect(error).toBeInstanceOf(StateSyncLogError)
      expect((error as StateSyncLogError).code).toBe("unavailable")
      expect((error as StateSyncLogError).message).toBe("unavailable")
    }
    const visible = await connection
      .sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
      .catch((e: unknown) => e)
    expect((visible as StateSyncLogError).code).toBe("tooLarge")
    expect((visible as StateSyncLogError).message).toBe("visible")
    expect(JSON.stringify(sentMessages(link.server))).not.toContain("secret")
  })

  it("answers unknown methods and broken requests with invalidValue", async () => {
    const { link, storeDoc } = await setup()
    const { docId } = storeDoc
    const request = (id: number, method: string, args: unknown[]) =>
      link.server.receive(encodeMessage({ type: "request", id, docId, method, args }))
    request(1, "subscribe", [])
    request(2, "docId", [])
    request(3, "toString", [])
    link.server.receive(encodeProtocolFrame([0, 4, docId, "getBlobs"]))
    request(5, "append", [])
    request(6, "commit", [null])
    link.server.receive(encodeProtocolFrame([0, 7, "getBlobs", [[]]])) // no docId
    await flush()
    const answers = sentMessages(link.server).map((m) => (m?.type === "error" ? [m.id, m.code] : m))
    expect(answers).toHaveLength(7)
    for (const id of [1, 2, 3, 4, 5, 6, 7]) expect(answers).toContainEqual([id, "invalidValue"])
    expect((await storedHead(storeDoc))?.lastIndex).toBe(0)
  })

  it("ignores messages that cannot be answered", async () => {
    const { link, connection, opened } = await setup()
    const garbage = [
      bytes(),
      bytes(1, 2, 3),
      bytes(0, 0, 0, 2, 123, 125),
      encodeProtocolFrame([0, "x", "d", "getBlobs", [[]]]),
      encodeProtocolFrame("hello"),
      encodeProtocolFrame([4, 1]),
      encodeProtocolFrame([5]),
      encodeMessage({ type: "result", id: 1, value: 1 }),
      encodeMessage({ type: "push", docId: "d", push: { kind: "behind" } }),
      encodeMessage({ type: "unsubscribe", docId: "never used" }),
      "text" as unknown as Uint8Array,
    ]
    for (const message of garbage) {
      expect(() => link.server.receive(message)).not.toThrow()
    }
    await flush()
    expect(link.server.sent).toEqual([])
    expect(opened).toEqual([connection.docId])
    expect((await headOf(connection))?.headVersion).toBe(1)
  })

  it("ignores malformed messages and unknown ids on the client", async () => {
    const { link, connection, pushes } = await setup()
    const { docId } = connection
    const call = headOf(connection)
    const garbage = [
      bytes(9, 9),
      encodeMessage({ type: "result", id: 999, value: "wrong" }),
      encodeMessage({ type: "error", id: 999, code: "notFound" }),
      encodeMessage({ type: "request", id: 1, docId, method: "getBlobs", args: [[]] }),
      encodeMessage({ type: "subscribe", docId, attempt: 1 }),
      encodeMessage({ type: "push", docId: "other", push: { kind: "behind" } }),
      encodeProtocolFrame([3, docId, { kind: "nope" }]),
    ]
    for (const message of garbage) {
      expect(() => link.client.receive(message)).not.toThrow()
    }
    expect((await call)?.headVersion).toBe(1)
    expect(pushes).toEqual([])
    expect(link.client.sent).toHaveLength(2) // the subscription and the call
  })

  it("rejects arguments that cannot be encoded", async () => {
    const { connection, link } = await setup()
    const call = connection.sync({
      version: 1n as unknown as number,
      write: true,
      at: "head",
      clients: [],
      limit: 1,
    })
    expect(await codeOf(call)).toBe("invalidValue")
    expect(link.client.sent).toHaveLength(1) // only the subscription
  })
})

describe("protocol link state", () => {
  it("fails at once while closed", async () => {
    const { connection, link } = await setup({ initialState: "closed" })
    expect(await codeOf(headOf(connection))).toBe("unavailable")
    const closed = connection.append({
      version: 1,
      generation: "g",
      incarnation: "k",
      client: "c",
      firstSeq: 1,
      baseIndex: 0,
      entries: [bytes(1)],
    })
    expect(await codeOf(closed)).toBe("unavailable")
    expect(link.client.sent).toEqual([])
  })

  it("holds the calls made while connecting and sends them when the link opens", async () => {
    const { connection, clientLink, link, pushes, storeDoc } = await setup({
      initialState: "connecting",
    })
    const history = await writeHistoryOf(storeDoc)
    const calls = [
      connection.putBlobs({ ...history, blobs: [{ key: "a", bytes: bytes(1) }] }),
      connection.getBlobs(["a"]),
    ]
    await flush()
    expect(link.client.sent).toEqual([])

    clientLink.notifyOpen()
    expect(sentMessages(link.client).map((message) => message?.type)).toEqual([
      "subscribe",
      "request",
      "request",
    ])
    expect(pushes).toEqual([{ kind: "behind" }])
    expect(await Promise.all(calls)).toEqual([undefined, [bytes(1)]])
  })

  it("does not tell a document whose read waited that it is behind", async () => {
    const { connection, clientLink, pushes, storeDoc } = await setup({
      initialState: "connecting",
    })
    const other: StateSyncLogPush[] = []
    clientLink.createConnection("other").subscribe((push) => other.push(push))
    const read = headOf(connection)
    clientLink.notifyOpen()
    expect((await read).headVersion).toBe(1)
    expect(pushes).toEqual([])
    expect(other).toEqual([{ kind: "behind" }])

    // and it hears what is written since
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    await flush()
    expect(pushes.map((push) => push.kind)).toEqual(["entries"])
  })

  it("tells a document whose waiting read could not be sent that it is behind", async () => {
    const { connection, clientLink, link, pushes } = await setup({ initialState: "connecting" })
    const { client: channel } = link
    const send = channel.send.bind(channel)
    channel.send = (message) => {
      if (decodeMessage(message)?.type === "request") throw new Error("not now")
      send(message)
    }
    const read = codeOf(headOf(connection))
    clientLink.notifyOpen()
    expect(pushes).toEqual([{ kind: "behind" }])
    expect(await read).toBe("unavailable")
  })

  it("gives a call that waited its whole time once it is sent", async () => {
    vi.useFakeTimers()
    const { connection, clientLink, link } = await setup({
      initialState: "connecting",
      callTimeoutMs: 1000,
    })
    link.up = false
    let code: string | undefined
    void codeOf(connection.getBlobs(["a"])).then((result) => {
      code = result
    })
    await vi.advanceTimersByTimeAsync(990)
    clientLink.notifyOpen()
    await vi.advanceTimersByTimeAsync(999)
    expect(code).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(code).toBe("unavailable")
  })

  it("fails the calls made while connecting when the link closes instead", async () => {
    const { connection, clientLink, link, pushes } = await setup({ initialState: "connecting" })
    const call = headOf(connection)
    clientLink.notifyClose()
    expect(await codeOf(call)).toBe("unavailable")
    expect(pushes).toEqual([{ kind: "disconnected" }])
    expect(await codeOf(headOf(connection))).toBe("unavailable")
    expect(link.client.sent).toEqual([])

    clientLink.notifyOpen()
    expect(pushes).toEqual([{ kind: "disconnected" }, { kind: "behind" }])
    expect((await headOf(connection))?.headVersion).toBe(1)
    expect(sentMessages(link.client).map((message) => message?.type)).toEqual([
      "subscribe",
      "request",
    ])
  })

  it("counts the wait while connecting towards the timeout", async () => {
    vi.useFakeTimers()
    const { connection, clientLink, link } = await setup({
      initialState: "connecting",
      callTimeoutMs: 1000,
    })
    let code: string | undefined
    void codeOf(headOf(connection)).then((result) => {
      code = result
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(code).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(code).toBe("unavailable")
    expect(vi.getTimerCount()).toBe(0)

    // a call that timed out is not sent later
    clientLink.notifyOpen()
    expect(sentMessages(link.client).map((message) => message?.type)).toEqual(["subscribe"])
  })

  it("rejects the calls in flight when the link closes", async () => {
    const { connection, clientLink, link, pushes } = await setup()
    link.up = false
    const calls = [
      headOf(connection),
      connection.sync({ version: 1, write: true, at: "head", clients: [], limit: 1 }),
    ]
    clientLink.notifyClose()
    expect(await Promise.all(calls.map(codeOf))).toEqual(["unavailable", "unavailable"])
    expect(pushes).toEqual([{ kind: "disconnected" }])
    expect(await codeOf(headOf(connection))).toBe("unavailable")
  })

  it("emits disconnected and behind once per change", async () => {
    const { connection, clientLink, pushes } = await setup()
    clientLink.notifyOpen()
    expect(pushes).toEqual([])
    clientLink.notifyClose()
    clientLink.notifyClose()
    expect(pushes).toEqual([{ kind: "disconnected" }])
    clientLink.notifyOpen()
    clientLink.notifyOpen()
    expect(pushes).toEqual([{ kind: "disconnected" }, { kind: "behind" }])
    expect((await headOf(connection))?.headVersion).toBe(1)
  })

  it("tells every connection that has listeners, and only those", async () => {
    const { clientLink, pushes } = await setup()
    const other = recordPushes(clientLink.createConnection("other"))
    const gone = recordPushes(clientLink.createConnection("gone"))
    gone.unsubscribe()
    clientLink.notifyClose()
    clientLink.notifyOpen()
    const expected = [{ kind: "disconnected" }, { kind: "behind" }]
    expect(pushes).toEqual(expected)
    expect(other.pushes).toEqual(expected)
    expect(gone.pushes).toEqual([])
  })

  it("subscribes again after a reconnection, since the new server side starts empty", async () => {
    const { store, storeDoc, clientLink, connection, link, stop, pushes } = await setup()
    const silent = clientLink.createConnection(storeDoc.docId + "-silent")
    recordPushes(silent).unsubscribe()
    await flush()

    // the socket drops: the server stops serving it and a new one takes over
    clientLink.notifyClose()
    stop.dispose()
    await storeDoc.createConnection().append(await appendArgs(store, [bytes(1)]))
    await flush()
    link.client.sent.length = 0
    new StateSyncLogProtocolServer({
      channel: link.server,
      store,
    })
    clientLink.notifyOpen()
    expect(sentMessages(link.client)).toEqual([
      { type: "subscribe", docId: connection.docId, attempt: 3 },
    ])
    await flush()

    await storeDoc.createConnection().append(await appendArgs(store, [bytes(2)]))
    await flush()
    expect(pushKinds(pushes)).toEqual(["disconnected", "behind", "entries"])
  })

  it("drops the answer to a call made before a reconnection", async () => {
    const { connection, clientLink } = await setup()
    const stale = headOf(connection)
    clientLink.notifyClose()
    clientLink.notifyOpen()
    const fresh = connection.getBlobs(["none"])
    expect(await codeOf(stale)).toBe("unavailable")
    expect(await fresh).toEqual([null])
  })

  it("fails with unavailable when the channel throws", async () => {
    const { connection, link } = await setup()
    link.throwOnSend = true
    expect(await codeOf(headOf(connection))).toBe("unavailable")
    link.throwOnSend = false
    expect((await headOf(connection))?.headVersion).toBe(1)
  })

  it("survives a channel that throws while subscribing", async () => {
    const { clientLink, link } = await setup()
    link.throwOnSend = true
    const connection = clientLink.createConnection("other")
    let unsubscribe = () => {}
    expect(() => {
      unsubscribe = connection.subscribe(() => {})
    }).not.toThrow()
    expect(() => unsubscribe()).not.toThrow()
  })

  it("survives a channel that throws on the server", async () => {
    const { connection, link, storeDoc } = await setup()
    const { docId } = connection
    const send = link.server.send
    link.server.send = () => {
      throw new Error("link down")
    }
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    link.client.send(
      encodeMessage({ type: "request", id: 50, docId, method: "getBlobs", args: [[]] })
    )
    await flush()
    link.server.send = send
    expect((await headOf(connection))?.lastIndex).toBe(1)
  })

  it("times out a call that gets no answer", async () => {
    vi.useFakeTimers()
    const link = createLink()
    const connection = new StateSyncLogProtocolClient({
      channel: link.client,
      callTimeoutMs: 1000,
    }).createConnection("x")
    let code: string | undefined
    void codeOf(headOf(connection)).then((result) => {
      code = result
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(code).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(code).toBe("unavailable")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("times out after 30 seconds by default and clears the timer of an answered call", async () => {
    vi.useFakeTimers()
    const { connection, link } = await setup()
    expect((await headOf(connection))?.headVersion).toBe(1)
    expect(vi.getTimerCount()).toBe(0)

    link.up = false
    let code: string | undefined
    void codeOf(headOf(connection)).then((result) => {
      code = result
    })
    await vi.advanceTimersByTimeAsync(29_999)
    expect(code).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(code).toBe("unavailable")
  })
})

describe("protocol with several documents", () => {
  async function setupTwo(options: Parameters<typeof setup>[0] = {}) {
    const context = await setup(options)
    const otherDoc = await context.store.createDoc({ initialState: {} })
    const other = context.clientLink.createConnection(otherDoc.docId)
    const otherPushes = recordPushes(other).pushes
    await flush()
    return { ...context, otherDoc, other, otherPushes }
  }

  it("keeps the calls and the pushes of each document apart", async () => {
    const { connection, other, pushes, otherPushes, storeDoc, otherDoc } = await setupTwo()
    expect(other.docId).toBe(otherDoc.docId)
    await connection.append(await appendArgs(storeDoc, [bytes(1), bytes(2)]))
    await other.putBlobs({
      ...(await writeHistoryOf(otherDoc)),
      blobs: [{ key: "key", bytes: bytes(9) }],
    })
    await flush()

    expect((await headOf(connection))?.lastIndex).toBe(2)
    expect((await headOf(other))?.lastIndex).toBe(0)
    expect((await connection.getBlobs(["key"]))[0]).toBeNull()
    expect((await other.getBlobs(["key"]))[0]).toEqual(bytes(9))
    // the entries, which their author is pushed as everyone else is, and of its document only
    expect(
      pushes.map((push) => push.kind === "entries" && push.entries.map((e) => e.index))
    ).toEqual([[1, 2]])
    expect(otherPushes).toEqual([])
    pushes.length = 0

    const { incarnation } = await writeHistoryOf(otherDoc)
    await otherDoc.delete()
    await flush()
    expect(otherPushes).toEqual([{ kind: "deleted", incarnation }])
    expect(pushes).toEqual([])
    expect((await storedHead(storeDoc))?.lastIndex).toBe(2)
  })

  it("opens each document once, when the client first uses it", async () => {
    const { connection, other, clientLink, opened } = await setupTwo()
    clientLink.createConnection("unused")
    await Promise.all([headOf(connection), headOf(connection), headOf(other)])
    await headOf(clientLink.createConnection(connection.docId))
    expect(opened).toEqual([connection.docId, other.docId])
  })

  it("shares one subscription between the connections to the same document", async () => {
    const { clientLink, connection, storeDoc, link, pushes } = await setup()
    const listener = vi.fn()
    const second = clientLink.createConnection(connection.docId)
    const unsubscribeA = second.subscribe(listener)
    const unsubscribeB = second.subscribe(listener)
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    await flush()
    expect(pushes).toHaveLength(1)
    expect(listener).toHaveBeenCalledTimes(2)

    unsubscribeA()
    unsubscribeA()
    unsubscribeB()
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(2)]))
    await flush()
    expect(pushes).toHaveLength(2)
    expect(listener).toHaveBeenCalledTimes(2)
    const types = sentMessages(link.client).map((message) => message?.type)
    expect(types).toEqual(["subscribe"])
  })

  it("subscribes on the server with the first listener and unsubscribes with the last", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const { link, clientLink } = serve(store)
    const connection = clientLink.createConnection(storeDoc.docId)
    const serverPushes = () => sentMessages(link.server).filter(isPush)
    const writer = storeDoc.createConnection()

    await writer.append(await appendArgs(store, [bytes(1)]))
    await flush()
    expect(serverPushes()).toHaveLength(0)

    const first = recordPushes(connection)
    const second = recordPushes(connection)
    await flush()
    await writer.append(await appendArgs(store, [bytes(2)]))
    await flush()
    expect(serverPushes()).toHaveLength(1)
    expect([first.pushes.length, second.pushes.length]).toEqual([1, 1])

    first.unsubscribe()
    await flush()
    await writer.append(await appendArgs(store, [bytes(3)]))
    await flush()
    expect(serverPushes()).toHaveLength(2)

    second.unsubscribe()
    await flush()
    await writer.append(await appendArgs(store, [bytes(4)]))
    await flush()
    expect(serverPushes()).toHaveLength(2)

    const again = recordPushes(connection)
    await flush()
    await writer.append(await appendArgs(store, [bytes(5)]))
    await flush()
    expect(serverPushes()).toHaveLength(3)
    expect(again.pushes).toHaveLength(1)
    expect(sentMessages(link.client).filter((m) => m?.type !== "request")).toEqual([
      { type: "subscribe", docId: storeDoc.docId, attempt: 1 },
      { type: "unsubscribe", docId: storeDoc.docId },
      { type: "subscribe", docId: storeDoc.docId, attempt: 2 },
    ])
  })

  it("follows the last of several subscription changes made while the document opens", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    let finishOpening = () => {}
    const { link, clientLink } = serve(
      store,
      () =>
        new Promise((resolve) => {
          finishOpening = () => resolve({})
        })
    )
    const connection = clientLink.createConnection(storeDoc.docId)
    recordPushes(connection).unsubscribe()
    const { pushes } = recordPushes(connection)
    await flush()
    finishOpening()
    await flush()
    await storeDoc.createConnection().append(await appendArgs(store, [bytes(1)]))
    await flush()
    expect(pushKinds(pushes)).toEqual(["entries"])
    expect(sentMessages(link.server).filter(isPush)).toHaveLength(1)
  })

  it("answers every call for a refused document with the error of the refusal, asking again at each", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const opened: string[] = []
    const { link, clientLink } = serve(store, (docId) => {
      opened.push(docId)
      if (docId === "secret") throw new StateSyncLogError("unauthorized")
      if (docId === "missing")
        return Promise.reject(new StateSyncLogError("notFound", "no such doc"))
      return {}
    })
    const secret = clientLink.createConnection("secret")
    const missing = clientLink.createConnection("missing")
    const allowed = clientLink.createConnection(storeDoc.docId)
    const { pushes } = recordPushes(secret)

    expect(await codeOf(headOf(secret))).toBe("unauthorized")
    expect(await codeOf(secret.append(await appendArgs(store, [bytes(1)])))).toBe("unauthorized")
    expect(await codeOf(secret.getBlobs(["key"]))).toBe("unauthorized")
    const error = await missing
      .sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(StateSyncLogError)
    expect(error).toMatchObject({ code: "notFound", message: "no such doc" })
    expect(await codeOf(headOf(missing))).toBe("notFound")
    expect((await headOf(allowed))?.headVersion).toBe(1)

    // a refusal is not kept: rights may have been given, or the document created
    expect(opened).toEqual(["secret", "secret", "secret", "missing", "missing", storeDoc.docId])
    expect(pushes).toEqual([])
    expect(sentMessages(link.server).filter(isPush)).toEqual([])
  })

  it("stops a document that is refused, and rejects its load", async () => {
    const { clientLink } = serve(new StateSyncLogStore(), () => {
      throw new StateSyncLogError("unauthorized")
    })
    const load = StateSyncLogDoc.load({
      connection: clientLink.createConnection("secret"),
    })
    expect(await codeOf(load)).toBe("unauthorized")
  })

  it("opens again after a failure that is not a refusal, and then subscribes", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const failures: unknown[] = [
      new Error("secret"),
      new StateSyncLogError("unavailable", "secret"),
    ]
    let attempts = 0
    const { link, clientLink } = serve(store, () => {
      attempts++
      const failure = failures.shift()
      if (failure) throw failure
      return {}
    })
    const connection = clientLink.createConnection(storeDoc.docId)
    const { pushes } = recordPushes(connection)

    const calls = [headOf(connection), headOf(connection)]
    expect(await Promise.all(calls.map(codeOf))).toEqual(["unavailable", "unavailable"])
    expect(attempts).toBe(1)
    expect(await codeOf(headOf(connection))).toBe("unavailable")
    expect(attempts).toBe(2)
    expect(JSON.stringify(sentMessages(link.server))).not.toContain("secret")

    expect(await connection.append(await appendArgs(store, [bytes(1)]))).toEqual({
      receipt: { seq: 1, index: 1 },
      sweptIndex: 0,
      headVersion: 1,
    })
    expect(attempts).toBe(3)
    await store
      .doc(storeDoc.docId)
      .createConnection()
      .append(await appendArgs(store, [bytes(2)]))
    await flush()
    // its own entry and the other's
    expect(pushKinds(pushes)).toEqual(["entries", "entries"])
    consoleError.mockRestore()
  })

  /**
   * Records, in the order they happen, the appends of a connection that are answered and the
   * entries that another connection of the same client is told of.
   */
  function recordOrder(
    connection: StateSyncLogConnection,
    sibling: StateSyncLogConnection,
    events: string[],
    store: StateSyncLogStore
  ) {
    sibling.subscribe((push) => {
      if (push.kind !== "entries") return
      for (const entry of push.entries) events.push(`${connection.docId} push ${entry.index}`)
    })
    const append = async (...values: number[]) => {
      const args = await appendArgs(store.doc(connection.docId), [bytes(...values)])
      const answer = await connection.append(args)
      if (answer.receipt === null) throw new Error("refused")
      events.push(`${connection.docId} answer ${answer.receipt.index}`)
    }
    return { append }
  }

  function expectPushesBeforeAnswers(events: string[], docId: string, count: number): void {
    for (let index = 1; index <= count; index++) {
      const push = events.indexOf(`${docId} push ${index}`)
      const answer = events.indexOf(`${docId} answer ${index}`)
      expect(push).toBeGreaterThanOrEqual(0)
      expect(answer).toBeGreaterThan(push)
    }
  }

  it("tells every connection of a client of an append before it is answered", async () => {
    // each of the two connections has one listener, which records what it is pushed
    const { connection, other, pushes, otherPushes, link, clientLink, store } = await setupTwo()
    const events: string[] = []
    const a = recordOrder(connection, clientLink.createConnection(connection.docId), events, store)
    const b = recordOrder(other, clientLink.createConnection(other.docId), events, store)
    await flush()

    await Promise.all([a.append(1), b.append(2), a.append(3)])
    await a.append(4)
    expectPushesBeforeAnswers(events, connection.docId, 3)
    expectPushesBeforeAnswers(events, other.docId, 1)
    // the connection that appends too: all of them hear the log from the server
    expect([pushKinds(pushes), pushKinds(otherPushes)]).toEqual([
      ["entries", "entries", "entries"],
      ["entries"],
    ])

    // one push per append comes down the wire, before its answer and without its bytes
    const wire = sentMessages(link.server).map((message) => message?.type)
    expect(wire.filter((type) => type === "echo")).toHaveLength(4)
    expect(wire.filter((type) => type === "push")).toHaveLength(0)
    expect(wire.filter((type) => type === "result")).toHaveLength(4)
  })

  it("keeps that order for what arrives while the document is still opening", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const { clientLink } = serve(store, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return {}
    })
    const connection = clientLink.createConnection(storeDoc.docId)
    const events: string[] = []
    const { append } = recordOrder(
      connection,
      clientLink.createConnection(storeDoc.docId),
      events,
      store
    )
    await Promise.all([append(1), append(2)])
    expectPushesBeforeAnswers(events, connection.docId, 2)
  })

  it("unsubscribes from every document when it stops serving", async () => {
    const subscribed = new Set<string>()
    const fake = (docId: string): StateSyncLogConnection => ({
      docId,
      append: () => Promise.reject(new StateSyncLogError("notFound")),
      sync: () => Promise.reject(new StateSyncLogError("notFound")),
      commit: () => Promise.reject(new StateSyncLogError("notFound")),
      putBlobs: () => Promise.resolve(),
      touchBlobs: ({ keys }) => Promise.resolve({ missing: [...keys], keptForMs: 1000 }),
      getBlobs: (keys) => Promise.resolve(keys.map(() => null)),
      subscribe() {
        subscribed.add(docId)
        return () => subscribed.delete(docId)
      },
      joinEphemeral: () => ({ show() {}, leave() {} }),
    })
    let finishOpening = () => {}
    const { clientLink, stop } = serve(connectionsOf(fake), (docId) =>
      docId === "late"
        ? new Promise((resolve) => {
            finishOpening = () => resolve({})
          })
        : {}
    )
    for (const docId of ["a", "b", "late"]) clientLink.createConnection(docId).subscribe(() => {})
    await flush()
    expect([...subscribed]).toEqual(["a", "b"])

    stop.dispose()
    expect([...subscribed]).toEqual([])
    finishOpening()
    await flush()
    expect([...subscribed]).toEqual([])
  })
})

describe("protocol slow-client cap", () => {
  it("drops entries while the client lags and then tells it that it is behind", async () => {
    vi.useFakeTimers()
    const { connection, link, storeDoc, pushes } = await setup({
      withUnsentBytes: true,
      maxUnsentBytes: 100,
    })
    const direct = storeDoc.createConnection()

    link.serverUnsentBytes = 100
    await direct.append(await appendArgs(storeDoc, [bytes(1)]))
    await flush()
    expect(pushKinds(pushes)).toEqual(["entries"])

    link.serverUnsentBytes = 101
    await direct.append(await appendArgs(storeDoc, [bytes(2)]))
    await flush()
    expect(pushKinds(pushes)).toEqual(["entries"])

    // still lagging: entries are dropped even though the queue is short again
    link.serverUnsentBytes = 0
    await direct.append(await appendArgs(storeDoc, [bytes(3)]))
    await flush()
    expect(pushKinds(pushes)).toEqual(["entries"])

    // responses always go through; a new head waits like the entries do: the `behind` covers it
    link.serverUnsentBytes = 500
    const head = await headOf(connection)
    if (!head) throw new Error("expected a head")
    expect(head.lastIndex).toBe(3)
    await direct.commit({
      ...(await writerOf(storeDoc)),
      expectedHeadVersion: head.headVersion,
      root: head.root,
      through: 0,
      keep: [],
      drop: [],
    })
    await flush()
    expect(pushKinds(pushes)).toEqual(["entries"])

    await vi.advanceTimersByTimeAsync(1000)
    expect(pushKinds(pushes)).toEqual(["entries"])

    link.serverUnsentBytes = 100
    await vi.advanceTimersByTimeAsync(250)
    expect(pushKinds(pushes)).toEqual(["entries", "behind"])
    expect(vi.getTimerCount()).toBe(0)

    await vi.advanceTimersByTimeAsync(1000)
    await direct.append(await appendArgs(storeDoc, [bytes(4)]))
    await flush()
    expect(pushKinds(pushes)).toEqual(["entries", "behind", "entries"])

    const read = await readLog(connection, 1, 10)
    expect(read.entries.map((entry) => entry.index)).toEqual([2, 3, 4])
  })

  it("tells each document that lost entries that it is behind, once", async () => {
    vi.useFakeTimers()
    const { store, clientLink, link, storeDoc, pushes } = await setup({
      withUnsentBytes: true,
      maxUnsentBytes: 100,
    })
    const [lostDoc, quietDoc, leftDoc] = await Promise.all(
      [1, 2, 3].map(() => store.createDoc({ initialState: {} }))
    )
    const lost = recordPushes(clientLink.createConnection(lostDoc.docId))
    const quiet = recordPushes(clientLink.createConnection(quietDoc.docId))
    const left = recordPushes(clientLink.createConnection(leftDoc.docId))
    await flush()

    link.serverUnsentBytes = 101
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(2)]))
    await lostDoc.createConnection().append(await appendArgs(lostDoc, [bytes(3)]))
    await leftDoc.createConnection().append(await appendArgs(leftDoc, [bytes(4)]))
    left.unsubscribe()
    await flush()
    expect(vi.getTimerCount()).toBe(1)

    link.serverUnsentBytes = 0
    await vi.advanceTimersByTimeAsync(250)
    expect(pushes).toEqual([{ kind: "behind" }])
    expect(lost.pushes).toEqual([{ kind: "behind" }])
    expect(quiet.pushes).toEqual([])
    expect(left.pushes).toEqual([])
    expect(sentMessages(link.server)).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("clears the poll when it stops serving", async () => {
    vi.useFakeTimers()
    const { link, storeDoc, pushes, stop } = await setup({
      withUnsentBytes: true,
      maxUnsentBytes: 10,
    })
    link.serverUnsentBytes = 11
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    expect(vi.getTimerCount()).toBe(1)
    stop.dispose()
    expect(vi.getTimerCount()).toBe(0)
    link.serverUnsentBytes = 0
    await vi.advanceTimersByTimeAsync(1000)
    expect(pushes).toEqual([])
  })

  it("uses a cap of 1 MB by default", async () => {
    const { link, storeDoc, pushes } = await setup({ withUnsentBytes: true })
    link.serverUnsentBytes = 1024 * 1024
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    await flush()
    expect(pushKinds(pushes)).toEqual(["entries"])
    link.serverUnsentBytes = 1024 * 1024 + 1
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(2)]))
    await flush()
    expect(pushKinds(pushes)).toEqual(["entries"])
  })

  it("never caps a channel that does not report its unsent bytes", async () => {
    const { storeDoc, pushes } = await setup({ maxUnsentBytes: 0 })
    await storeDoc.createConnection().append(await appendArgs(storeDoc, [bytes(1)]))
    await flush()
    expect(pushKinds(pushes)).toEqual(["entries"])
  })
})

describe("protocol end to end", () => {
  type State = { x?: number }

  it("syncs documents through a channel, several of them over one link", async () => {
    const store = new StateSyncLogStore()
    const first = await store.createDoc({ initialState: {} })
    const second = await store.createDoc({ initialState: {} })

    const connect = (initialState?: "connecting") => {
      const link = createLink()
      new StateSyncLogProtocolServer({
        channel: link.server,
        store,
      })
      return new StateSyncLogProtocolClient({ channel: link.client, initialState })
    }
    const alice = connect()
    const bob = connect("connecting")

    const docs: StateSyncLogDoc<State>[] = []
    const load = async (link: typeof alice, docId: string) => {
      const doc = await StateSyncLogDoc.load<State>({
        connection: link.createConnection(docId),
      })
      docs.push(doc)
      return doc
    }
    try {
      // a load that starts before the link is open waits for it
      const loading = Promise.all([load(bob, first.docId), load(bob, second.docId)])
      bob.notifyOpen()
      const [bobFirst, bobSecond] = await loading
      const aliceFirst = await load(alice, first.docId)
      const aliceSecond = await load(alice, second.docId)

      update(() => {
        draft(aliceFirst).x = 1
      })
      update(() => {
        draft(aliceSecond).x = 2
      })
      await Promise.all([aliceFirst.whenSynced(), aliceSecond.whenSynced()])
      await vi.waitFor(() => {
        expect(bobFirst.getState()).toEqual({ x: 1 })
        expect(bobSecond.getState()).toEqual({ x: 2 })
      })
    } finally {
      for (const doc of docs) doc.dispose()
    }
  })
})
