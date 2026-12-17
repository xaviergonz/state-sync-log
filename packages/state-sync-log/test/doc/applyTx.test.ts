import { describe, expect, it } from "vitest"
import {
  applyOps,
  failValidation,
  type StateSyncLogApplyTx,
  type StateSyncLogDoc,
  type StateSyncLogStop,
  type StateSyncLogTxRejected,
} from "../../src/index"
import { createTestStore, flakyConnection, loadDoc, recordStops, settle } from "../utils"

type State = { list: number[] }

/** A mirror that keeps its own copy of the state and vetoes lists longer than `max`. */
function createMirror(max: number) {
  const mirror = {
    state: null as State | null,
    calls: [] as string[],
    batches: 0,
    applyTx: {
      reset(state) {
        mirror.calls.push("reset")
        mirror.state = state
      },
      batch(run) {
        mirror.batches++
        run()
      },
      apply(ops, { previous, candidate, inverseOps, source }) {
        mirror.calls.push(`apply:${source}`)
        expect(mirror.state).toStrictEqual(previous)
        const next = applyOps(mirror.state!, ops)
        expect(next).toStrictEqual(candidate)
        expect(applyOps(next, inverseOps)).toStrictEqual(previous)
        if (next.list.includes(13)) failValidation("unlucky")
        if (next.list.length > max) failValidation()
        mirror.state = next
      },
      revert(inverseOps, { previous, candidate }) {
        mirror.calls.push("revert")
        expect(mirror.state).toStrictEqual(candidate)
        mirror.state = applyOps(mirror.state!, inverseOps)
        expect(mirror.state).toStrictEqual(previous)
      },
    } satisfies StateSyncLogApplyTx<State>,
  }
  return mirror
}

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { list: [] } })
  const open = async (max = 3) => {
    const mirror = createMirror(max)
    const connection = flakyConnection(storeDoc)
    const rejected: StateSyncLogTxRejected[] = []
    const stops: StateSyncLogStop[] = []
    const doc = await loadDoc<State>({
      connection,
      autoCommit: false,
      applyTx: mirror.applyTx,
      whileLoading: (doc) => {
        doc.subscribeTxRejected((event) => rejected.push(event))
        recordStops(doc, stops)
      },
    })
    doc.subscribe((state) => expect(mirror.state).toStrictEqual(state))
    return { doc, connection, mirror, rejected, stops }
  }
  return { storeDoc, open }
}

const push = (doc: StateSyncLogDoc<State>, value: number) =>
  doc.emit([{ kind: "addToSet", path: ["list"], value }])

describe("applyTx", () => {
  it("resets the mirror at load and applies each emit to it", async () => {
    const { open } = await setup()
    const { doc, mirror } = await open()
    expect(mirror.calls).toEqual(["reset"])
    push(doc, 1)
    expect(mirror.calls).toEqual(["reset", "apply:local"])
    expect(mirror.state).toStrictEqual({ list: [1] })

    // the log confirming its own txs, in order, does not touch the mirror
    push(doc, 2)
    await doc.whenSynced()
    expect(mirror.calls).toEqual(["reset", "apply:local", "apply:local"])
    expect(mirror.batches).toBeGreaterThan(0)
  })

  it("lets the mirror veto an emit", async () => {
    const { open } = await setup()
    const { doc, mirror } = await open(1)
    push(doc, 1)
    expect(() => push(doc, 2)).toThrow(expect.objectContaining({ code: "validation" }))
    expect(() => push(doc, 13)).toThrow("unlucky")
    expect(mirror.state).toStrictEqual({ list: [1] })
    expect(doc.getState()).toStrictEqual({ list: [1] })
  })

  it("reverts pending txs, applies what arrived and applies them again, in one batch", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: b, connection, mirror } = await open()

    connection.setOnline(false)
    push(b, 10)
    push(b, 11)
    push(a, 1)
    await a.whenSynced()

    mirror.calls.length = 0
    const batches = mirror.batches
    connection.setOnline(true)
    await settle()
    expect(mirror.calls.slice(0, 5)).toEqual([
      "revert",
      "revert",
      "apply:remote",
      "apply:remote",
      "apply:remote",
    ])
    await b.whenSynced()
    expect(mirror.batches).toBeGreaterThan(batches)
    expect(mirror.state).toStrictEqual({ list: [1, 10, 11] })
    expect(b.getState()).toStrictEqual(a.getState())
  })

  it("rejects for everyone what the mirror vetoes during replay", async () => {
    const { open } = await setup()
    const { doc: a, mirror: mirrorA, rejected: rejectedA } = await open()
    const { doc: b, connection, mirror: mirrorB, rejected: rejectedB } = await open()

    connection.setOnline(false)
    push(a, 1)
    push(a, 2)
    push(b, 10)
    push(b, 11)
    await a.whenSynced()
    connection.setOnline(true)
    await b.whenSynced()

    expect(a.getState()).toStrictEqual({ list: [1, 2, 10] })
    expect(b.getState()).toStrictEqual(a.getState())
    expect(mirrorA.state).toStrictEqual(a.getState())
    expect(mirrorB.state).toStrictEqual(a.getState())
    // decided by everyone, told to its author
    expect(rejectedA.map((event) => event.reason)).toEqual([])
    expect(rejectedB.map((event) => event.reason)).toEqual(["validation"])
  })

  it("stops when the mirror breaks", async () => {
    const { open, storeDoc } = await setup()
    const { doc: a } = await open()
    const stops: StateSyncLogStop[] = []
    const b = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      applyTx: {
        reset() {},
        apply() {
          throw new Error("bug")
        },
        revert() {},
      },
      whileLoading: (doc) => recordStops(doc, stops),
    })
    push(a, 1)
    await a.whenSynced()
    expect(stops.map((stop) => stop.reason)).toEqual(["validatorFault"])
    expect(b.getStatus().stopped?.reason).toBe("validatorFault")
  })

  it("resets the mirror when the state jumps to a head", async () => {
    const { open } = await setup()
    const { doc: a } = await open()
    const { doc: b, connection, mirror } = await open()
    connection.setOnline(false)
    push(b, 10)
    push(a, 1)
    push(a, 2)
    await a.commit()
    mirror.calls.length = 0
    connection.setOnline(true)
    await b.whenSynced()
    expect(mirror.calls[0]).toBe("reset")
    expect(mirror.state).toStrictEqual({ list: [1, 2, 10] })
    expect(b.getState()).toStrictEqual(a.getState())
  })
})
