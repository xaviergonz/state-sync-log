import { describe, expect, it } from "vitest"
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
import { appendArgs, settle, wrappedStore } from "../utils"
import { createLink } from "./testLink"

async function flush(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve()
}

type State = { a: number; b: number }

async function createStoreDoc() {
  const store = new StateSyncLogStore()
  store.dispose()
  const storeDoc = await store.createDoc<State>({ initialState: { a: 0, b: 0 } })
  return { store, storeDoc }
}

/** A client of a channel that serves the documents of the store, through `served` if given. */
function channelClient(
  store: StateSyncLogStore,
  served: Pick<StateSyncLogProtocolServerOptions, "store" | "access"> = { store }
) {
  const link = createLink()
  new StateSyncLogProtocolServer({ channel: link.server, ...served })
  const client = new StateSyncLogProtocolClient({ channel: link.client })
  const received = () => link.server.sent.reduce((total, message) => total + message.length, 0)
  return { link, client, received }
}

function listen(connection: StateSyncLogConnection) {
  const pushes: StateSyncLogPush[] = []
  connection.subscribe((push) => pushes.push(push))
  return pushes
}

const entryOf = (length: number, fill: number) => new Uint8Array(length).fill(fill)

/** Counts the calls that bring entries down: the reads, and the entries pushed. */
function counted(inner: StateSyncLogConnection) {
  const count = { reads: 0, pushed: 0 }
  const connection: StateSyncLogConnection = {
    ...inner,
    sync: (args) => {
      if (args.limit > 0) count.reads++
      return inner.sync(args)
    },
    subscribe: (listener) =>
      inner.subscribe((push) => {
        if (push.kind === "entries") count.pushed += push.entries.length
        listener(push)
      }),
  }
  return { connection, count }
}

const load = (connection: StateSyncLogConnection) =>
  StateSyncLogDoc.load<State>({ connection, autoCommit: false })

describe("the entries of an append are pushed to whoever wrote them too", () => {
  it("a document is pushed what it wrote, and does not read it", async () => {
    const { storeDoc } = await createStoreDoc()
    const author = counted(storeDoc.createConnection())
    const reader = counted(storeDoc.createConnection())
    const doc = await load(author.connection)
    const other = await load(reader.connection)
    const before = { ...author.count }

    update(() => {
      draft(doc).a = 1
    })
    await settle()
    update(() => {
      draft(doc).a = 2
    })
    await settle()

    expect(doc.getSyncedState()).toEqual({ a: 2, b: 0 })
    expect(doc.getStatus().pendingTxs).toBe(0)
    expect(author.count).toEqual({ reads: before.reads, pushed: before.pushed + 2 })
    expect(other.getSyncedState()).toEqual({ a: 2, b: 0 })
    expect(reader.count.pushed).toBe(2)
  })

  it("an answer that is late holds nothing back, and nothing is read", async () => {
    const { storeDoc } = await createStoreDoc()
    const inner = storeDoc.createConnection()
    let answer = () => {}
    const { connection, count } = counted({
      ...inner,
      // the entries are in the log at once; the answer comes when the test says
      append: async (entries) => {
        const result = await inner.append(entries)
        await new Promise<void>((resolve) => {
          answer = resolve
        })
        return result
      },
    })
    const doc = await load(connection)
    const other = await load(storeDoc.createConnection())
    const before = { ...count }

    update(() => {
      draft(doc).a = 1
    })
    await settle()
    update(() => {
      draft(other).b = 1
    })
    await settle()
    // both were pushed, in the order of the log: the answer is not waited for
    expect(doc.getSyncedState()).toEqual({ a: 1, b: 1 })
    expect(doc.getStatus().pendingTxs).toBe(0)

    answer()
    await settle()
    expect(doc.getSyncedState()).toEqual({ a: 1, b: 1 })
    expect(count.reads).toBe(before.reads)
  })

  it("a document that is not pushed what it wrote reads it when the answer comes", async () => {
    const { storeDoc } = await createStoreDoc()
    const { connection, count } = counted(storeDoc.createConnection())
    // a push that is lost, or a connection that leaves its author out
    const doc = await load({ ...connection, subscribe: () => () => {} })
    const before = count.reads
    update(() => {
      draft(doc).a = 1
    })
    await settle()
    expect(doc.getSyncedState()).toEqual({ a: 1, b: 0 })
    expect(doc.getStatus().pendingTxs).toBe(0)
    expect(count.reads).toBe(before + 1)
  })

  it("over a channel, the author of an entry is pushed it as everyone else is", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const author = channelClient(store)
    const reader = channelClient(store)
    const mine = author.client.createConnection(storeDoc.docId)
    const minePushes = listen(mine)
    const theirs = listen(reader.client.createConnection(storeDoc.docId))
    await flush()

    const entries = [entryOf(100, 1), entryOf(100, 2), entryOf(100, 3)]
    const answer = await mine.append(
      await appendArgs(store, entries, undefined, { client: "me", firstSeq: 4 })
    )
    await flush()

    expect(answer).toEqual({ kind: "ok", receipt: { seq: 6, index: 3 }, headVersion: 1 })
    expect(theirs).toEqual([
      {
        kind: "entries",
        entries: entries.map((bytes, i) => ({
          index: 1 + i,
          client: "me",
          seq: 4 + i,
          bytes,
        })),
        headVersion: 1,
        incarnation: expect.any(String),
      },
    ])
    expect(minePushes).toEqual(theirs)
  })

  it("over a channel, the bytes of an append are not sent back to whoever sent them", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const author = channelClient(store)
    const reader = channelClient(store)
    const mine = author.client.createConnection(storeDoc.docId)
    const minePushes = listen(mine)
    const theirs = listen(reader.client.createConnection(storeDoc.docId))
    await flush()
    const before = { author: author.received(), reader: reader.received() }

    const entries = [entryOf(100_000, 1), entryOf(100_000, 2), entryOf(100_000, 3)]
    await mine.append(await appendArgs(store, entries))
    await flush()

    // the push and the answer, with where the entries are and nothing of what is in them
    expect(author.received() - before.author).toBeLessThan(200)
    expect(reader.received() - before.reader).toBeGreaterThan(300_000)
    // and what the author hears is what everyone else does, with the bytes it sent
    expect(minePushes).toEqual(theirs)
    const [push] = minePushes
    expect(push.kind === "entries" && push.entries.map((entry) => entry.bytes)).toEqual(entries)
    expect(push.kind === "entries" && push.entries[2].bytes).toBe(entries[2])
  })

  it("a store that pushes copies of the bytes has them sent whole to their author", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const author = channelClient(store, {
      store: wrappedStore(store, (inner) => ({
        ...inner,
        subscribe: (listener) =>
          inner.subscribe((push) =>
            listener(
              push.kind === "entries"
                ? {
                    ...push,
                    entries: push.entries.map((entry) => ({
                      ...entry,
                      bytes: entry.bytes.slice(),
                    })),
                  }
                : push
            )
          ),
      })),
    })
    const mine = author.client.createConnection(storeDoc.docId)
    const minePushes = listen(mine)
    await flush()

    const entries = [entryOf(100, 1), entryOf(100, 2)]
    await mine.append(await appendArgs(store, entries, undefined, { client: "me", firstSeq: 1 }))
    await flush()
    expect(minePushes).toEqual([
      {
        kind: "entries",
        entries: entries.map((bytes, i) => ({
          index: 1 + i,
          client: "me",
          seq: 1 + i,
          bytes,
        })),
        headVersion: 1,
        incarnation: expect.any(String),
      },
    ])
  })

  it("an array of entries changed after the call does not change what its author hears", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const { client } = channelClient(store)
    const mine = client.createConnection(storeDoc.docId)
    const pushes = listen(mine)
    await flush()

    const args = await appendArgs(store, [entryOf(1, 1), entryOf(1, 2)])
    const answer = mine.append(args)
    // what went is what was in it when it was called
    args.entries.reverse()
    await answer
    await flush()
    const [push] = pushes
    expect(push.kind === "entries" && push.entries.map((entry) => entry.bytes[0])).toEqual([1, 2])
  })

  it("two appends of one client in flight are each told where theirs are", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const { client } = channelClient(store)
    const mine = client.createConnection(storeDoc.docId)
    const pushes = listen(mine)
    await flush()

    const first = [entryOf(10, 1)]
    const second = [entryOf(10, 2), entryOf(10, 3)]
    await Promise.all([
      mine.append(await appendArgs(store, first)),
      mine.append(await appendArgs(store, second)),
    ])
    await flush()
    expect(
      pushes.map((push) => push.kind === "entries" && push.entries.map((entry) => entry.index))
    ).toEqual([[1], [2, 3]])
    expect(
      pushes.flatMap((push) => (push.kind === "entries" ? push.entries : [])).map((e) => e.bytes)
    ).toEqual([...first, ...second])
  })

  it("every connection of the channel to the document hears the one push", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const { client, link } = channelClient(store)
    const mine = client.createConnection(storeDoc.docId)
    const minePushes = listen(mine)
    const sibling = listen(client.createConnection(storeDoc.docId))
    await flush()
    const before = link.server.sent.length

    await mine.append(await appendArgs(store, [entryOf(100, 1), entryOf(100, 2)]))
    await flush()

    // the push and the answer
    expect(link.server.sent.length - before).toBe(2)
    expect(minePushes).toHaveLength(1)
    expect(sibling).toEqual(minePushes)
  })

  it("an answer that cannot be read makes the document read the log", async () => {
    const { storeDoc } = await createStoreDoc()
    const { connection, count } = counted(storeDoc.createConnection())
    const doc = await load({
      ...connection,
      // a server of other code: no index in its answer
      append: async (args) => {
        await connection.append(args)
        return {} as Awaited<ReturnType<StateSyncLogConnection["append"]>>
      },
    })
    const before = count.reads
    update(() => {
      draft(doc).a = 1
    })
    await settle()
    expect(doc.getSyncedState()).toEqual({ a: 1, b: 0 })
    expect(doc.getStatus().pendingTxs).toBe(0)
    expect(count.reads).toBe(before + 1)
  })

  it("two documents on one channel both end with what either writes", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const { client } = channelClient(store)
    const one = await load(client.createConnection(storeDoc.docId))
    const two = await load(client.createConnection(storeDoc.docId))
    const far = await load(storeDoc.createConnection())
    update(() => {
      draft(one).a = 1
    })
    update(() => {
      draft(two).b = 1
    })
    update(() => {
      draft(far).a = 5
    })
    await settle()
    // whichever of the two that set `a` came last in the log
    const state = far.getSyncedState()
    expect(state.b).toBe(1)
    expect([1, 5]).toContain(state.a)
    for (const doc of [one, two, far]) {
      expect(doc.getSyncedState()).toEqual(state)
      expect(doc.getStatus().pendingTxs).toBe(0)
    }
  })

  it("a connection that takes the entries out of the array it is given is answered all the same", async () => {
    const { storeDoc } = await createStoreDoc()
    const inner = storeDoc.createConnection()
    const doc = await load({
      ...inner,
      append: (args) => inner.append({ ...args, entries: args.entries.splice(0) }),
    })
    update(() => {
      draft(doc).a = 1
    })
    await settle()
    expect(doc.getSyncedState()).toEqual({ a: 1, b: 0 })
    expect(doc.getStatus().pendingTxs).toBe(0)
  })

  it("an answer says where the last entry is, and nothing else of it is needed", async () => {
    const { storeDoc } = await createStoreDoc()
    const { connection, count } = counted(storeDoc.createConnection())
    const doc = await load({
      ...connection,
      append: async (entries) => {
        const answer = await connection.append(entries)
        if (answer.kind !== "ok") throw new Error("refused")
        const { kind, receipt, headVersion } = answer
        return { kind, receipt: { seq: receipt.seq, index: receipt.index }, headVersion }
      },
    })
    const before = count.reads
    update(() => {
      draft(doc).a = 1
    })
    await settle()
    update(() => {
      draft(doc).b = 1
    })
    await settle()
    expect(doc.getSyncedState()).toEqual({ a: 1, b: 1 })
    expect(doc.getStatus().pendingTxs).toBe(0)
    expect(count.reads).toBe(before)
  })

  it("a listener that subscribes while an append is on its way is pushed its entries", async () => {
    const { storeDoc } = await createStoreDoc()
    const connection = storeDoc.createConnection()
    const early: StateSyncLogPush[] = []
    const unsubscribe = connection.subscribe((push) => early.push(push))
    // the document that appends is disposed, and another one is loaded on the connection
    const pending = connection.append(await appendArgs(storeDoc, [entryOf(10, 1)]))
    unsubscribe()
    const later = listen(connection)
    await pending
    expect(early).toEqual([])
    expect(later.map((push) => push.kind)).toEqual(["entries"])
  })

  it("over a channel too: a listener that subscribes while an append is on its way is told", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const { client } = channelClient(store)
    const connection = client.createConnection(storeDoc.docId)
    const unsubscribe = connection.subscribe(() => {})
    await flush()
    const pending = connection.append(await appendArgs(store, [entryOf(10, 1)]))
    unsubscribe()
    const later = listen(connection)
    await pending
    await flush()
    expect(later.some((push) => push.kind === "entries" && push.entries[0].index === 1)).toBe(true)
  })

  it("an append whose answer does not come in time is pushed all the same", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const link = createLink()
    let answer = () => {}
    new StateSyncLogProtocolServer({
      channel: link.server,
      store: wrappedStore(store, (inner) => ({
        ...inner,
        append: async (entries) => {
          const result = await inner.append(entries)
          await new Promise<void>((resolve) => {
            answer = resolve
          })
          return result
        },
      })),
    })
    const client = new StateSyncLogProtocolClient({ channel: link.client, callTimeoutMs: 20 })
    const mine = client.createConnection(storeDoc.docId)
    const sibling = listen(client.createConnection(storeDoc.docId))
    await flush()
    const mineHeard = listen(mine)
    await expect(mine.append(await appendArgs(store, [entryOf(10, 1)]))).rejects.toThrow()
    // the entry is in the log, and the push said so to them all: no answer was waited for
    expect(sibling.map((push) => push.kind)).toEqual(["entries"])
    expect(mineHeard).toEqual(sibling)
    answer()
    await flush()
    // and when the answer comes all the same, there is nobody to hear it and nothing to tell
    expect(sibling.map((push) => push.kind)).toEqual(["entries"])
  })

  it("an append written after its call was given up on makes its client read", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const link = createLink()
    let write = () => {}
    new StateSyncLogProtocolServer({
      channel: link.server,
      store: wrappedStore(store, (inner) => ({
        ...inner,
        append: async (entries) => {
          await new Promise<void>((resolve) => {
            write = resolve
          })
          return inner.append(entries)
        },
      })),
    })
    const client = new StateSyncLogProtocolClient({ channel: link.client, callTimeoutMs: 20 })
    const mine = client.createConnection(storeDoc.docId)
    const sibling = listen(client.createConnection(storeDoc.docId))
    await flush()
    await expect(mine.append(await appendArgs(store, [entryOf(10, 1)]))).rejects.toThrow()
    expect(sibling).toEqual([])
    write()
    await flush()
    // its entries come back without their bytes, which went with the call
    expect(sibling.map((push) => push.kind)).toEqual(["behind"])
  })

  it("an append answered with an error that is in the log was pushed", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const { client } = channelClient(store, {
      store: wrappedStore(store, (inner) => ({
        ...inner,
        append: async (entries) => {
          await inner.append(entries)
          throw new StateSyncLogError("unavailable")
        },
      })),
    })
    const mine = client.createConnection(storeDoc.docId)
    const sibling = listen(client.createConnection(storeDoc.docId))
    await flush()
    await expect(mine.append(await appendArgs(store, [entryOf(10, 1)]))).rejects.toThrow()
    expect(sibling.map((push) => push.kind)).toEqual(["entries"])
  })

  it("a channel whose connection to a document fails to open is subscribed through the next", async () => {
    const { store, storeDoc } = await createStoreDoc()
    let fail = () => {}
    let opened = 0
    const { client } = channelClient(store, {
      store,
      access: () => {
        if (opened++ > 0) return {}
        return new Promise((_, reject) => {
          fail = () => reject(new StateSyncLogError("unavailable"))
        })
      },
    })
    const connection = client.createConnection(storeDoc.docId)
    const pushes = listen(connection)
    const first = connection.sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
    await flush()
    fail()
    await expect(first).rejects.toMatchObject({ code: "unavailable" })
    // the call after it opens the document again, and the subscription goes with it
    await connection.sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
    await flush()
    await storeDoc.createConnection().append(await appendArgs(store, [entryOf(10, 1)]))
    await flush()
    expect(pushes.map((push) => push.kind)).toEqual(["entries"])
  })

  it("the refusal of an append of a connection that was lost since is not the word of this one", async () => {
    const { storeDoc } = await createStoreDoc()
    const inner = storeDoc.createConnection()
    const listeners = new Set<(push: StateSyncLogPush) => void>()
    inner.subscribe((push) => {
      for (const listener of [...listeners]) listener(push)
    })
    let refuse: (() => void) | undefined
    const doc = await load({
      ...inner,
      append: (entries) => {
        if (refuse !== undefined) return inner.append(entries)
        return new Promise((_, reject) => {
          refuse = () => reject(new StateSyncLogError("unauthorized"))
        })
      },
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    })
    update(() => {
      draft(doc).a = 1
    })
    await settle()
    // the connection comes back, to a server that lets this client write
    for (const listener of [...listeners]) listener({ kind: "behind" })
    await settle()
    update(() => {
      draft(doc).b = 1
    })
    await settle()
    refuse?.()
    await settle()
    expect(doc.getSyncedState()).toEqual({ a: 1, b: 1 })
    expect(doc.getStatus().pendingTxs).toBe(0)
  })

  it("two documents loaded with one connection both end with what either writes", async () => {
    const { storeDoc } = await createStoreDoc()
    const connection = storeDoc.createConnection()
    const a = await load(connection)
    const b = await load(connection)
    update(() => {
      draft(a).a = 1
    })
    await settle()
    update(() => {
      draft(b).b = 1
    })
    await settle()
    expect(a.getSyncedState()).toEqual({ a: 1, b: 1 })
    expect(b.getSyncedState()).toEqual({ a: 1, b: 1 })
  })

  it("over a channel too: two documents loaded with one connection", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const { client } = channelClient(store)
    const connection = client.createConnection(storeDoc.docId)
    const a = await load(connection)
    const b = await load(connection)
    update(() => {
      draft(a).a = 1
    })
    await settle()
    update(() => {
      draft(b).b = 1
    })
    await settle()
    expect(a.getSyncedState()).toEqual({ a: 1, b: 1 })
    expect(b.getSyncedState()).toEqual({ a: 1, b: 1 })
  })

  it("over a channel, an append whose first entries the log had is pushed the rest", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const author = channelClient(store)
    const reader = channelClient(store)
    const mine = author.client.createConnection(storeDoc.docId)
    const minePushes = listen(mine)
    const theirs = listen(reader.client.createConnection(storeDoc.docId))
    await flush()

    const as = { client: "me", firstSeq: 1, baseIndex: 0 }
    const first = [entryOf(1000, 1), entryOf(1000, 2)]
    await mine.append(await appendArgs(store, first, undefined, as))
    await flush()
    const before = { author: author.received(), pushes: minePushes.length }

    // sent again, as after an answer that was lost, with what was written since
    const again = [...first, entryOf(1000, 3), entryOf(1000, 4)]
    const answer = await mine.append(await appendArgs(store, again, undefined, as))
    await flush()

    expect(answer).toEqual({ kind: "ok", receipt: { seq: 4, index: 4 }, headVersion: 1 })
    // only the ones the log did not have, each with its number, and without their bytes
    const rest = {
      kind: "entries",
      entries: [
        { index: 3, client: "me", seq: 3, bytes: again[2] },
        { index: 4, client: "me", seq: 4, bytes: again[3] },
      ],
      headVersion: 1,
      incarnation: expect.any(String),
    }
    expect(minePushes.slice(before.pushes)).toEqual([rest])
    expect(theirs.at(-1)).toEqual(rest)
    expect(theirs).toHaveLength(2)
    expect(author.received() - before.author).toBeLessThan(200)
    const [push] = minePushes.slice(before.pushes)
    expect(push.kind === "entries" && push.entries[1].bytes).toBe(again[3])
  })

  it("over a channel, an append the log had whole is answered and nothing is pushed", async () => {
    const { store, storeDoc } = await createStoreDoc()
    const { client } = channelClient(store)
    const mine = client.createConnection(storeDoc.docId)
    await flush()
    const as = { client: "me", firstSeq: 1, baseIndex: 0 }
    const entries = [entryOf(10, 1), entryOf(10, 2)]
    await mine.append(await appendArgs(store, entries, undefined, as))
    await flush()
    const pushes = listen(mine)
    expect(await mine.append(await appendArgs(store, entries, undefined, as))).toEqual({
      kind: "ok",
      receipt: { seq: 2, index: 2 },
      headVersion: 1,
    })
    await flush()
    expect(pushes).toEqual([])
    // and the one after it is told where it is, as any other
    await mine.append(await appendArgs(store, [entryOf(10, 3)], undefined, { ...as, firstSeq: 3 }))
    await flush()
    expect(
      pushes.map((push) => push.kind === "entries" && push.entries.map((e) => [e.index, e.seq]))
    ).toEqual([[[3, 3]]])
  })

  it("over a channel, an append the log does not take is answered so, and not as an error", async () => {
    const clock = { now: 1000 }
    const store = new StateSyncLogStore({ now: () => clock.now, offlineWindowMs: 100 })
    store.dispose()
    const storeDoc = await store.createDoc<State>({ initialState: { a: 0, b: 0 } })
    const { client } = channelClient(store)
    const mine = client.createConnection(storeDoc.docId)
    const pushes = listen(mine)
    await flush()

    await mine.append(
      await appendArgs(store, [entryOf(10, 1)], undefined, { client: "me", firstSeq: 1 })
    )
    await flush()
    // one before it is neither in the log nor in the call
    expect(
      await mine.append(
        await appendArgs(store, [entryOf(10, 3)], undefined, { client: "me", firstSeq: 3 })
      )
    ).toEqual({ kind: "outOfSequence", receipt: { seq: 1, index: 1 }, headVersion: 1 })

    // the store forgets who wrote long ago when a commit comes
    clock.now += 1000
    const doc = await load(storeDoc.createConnection())
    await doc.commit()
    doc.dispose()
    const { headVersion } = await storeDoc.readCommittedState()
    expect(
      await mine.append(
        await appendArgs(store, [entryOf(10, 2)], undefined, {
          client: "me",
          firstSeq: 2,
          baseIndex: 0,
        })
      )
    ).toEqual({ kind: "expired", sweptIndex: 1, headVersion })
    await flush()
    // nothing of either got in
    expect(pushes.flatMap((push) => (push.kind === "entries" ? push.entries : []))).toHaveLength(1)
    expect((await storeDoc.readCommittedState()).lastIndex).toBe(1)
  })
})
