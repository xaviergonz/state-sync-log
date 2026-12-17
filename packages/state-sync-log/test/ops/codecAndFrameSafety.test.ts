import { expect, it } from "vitest"
import { decodeEntry, FORMAT_TAG } from "../../src/encoding/codec"
import { decodeFrame } from "../../src/encoding/frame"
import { applyOps, type StateSyncLogOp } from "../../src/index"

it("decodeEntry does not resolve Array.prototype properties as op kinds", () => {
  for (const badCode of ["map", "constructor", "length", "toString"]) {
    const body = new TextEncoder().encode(JSON.stringify([[[badCode, [], "a", 1]]]))
    const bytes = new Uint8Array(body.length + 1)
    bytes[0] = FORMAT_TAG
    bytes.set(body, 1)
    const tx = decodeEntry({ client: "c1", seq: 1, bytes })
    expect(tx).not.toBeNull()
    expect(tx).not.toBe("newerFormat")
    const op = (tx as { ops: StateSyncLogOp[] }).ops[0]
    expect(op.kind).toBe(badCode)
    expect(() => applyOps({}, [op])).toThrowError(/unknown operation kind/)
  }
})

it("decodeFrame rejects frames containing unreferenced binary parts", () => {
  const header = new TextEncoder().encode(JSON.stringify({ v: 1, p: [2], m: { ok: true } }))
  const frame = new Uint8Array(4 + header.length + 2)
  new DataView(frame.buffer).setUint32(0, header.length)
  frame.set(header, 4)
  frame.set([1, 2], 4 + header.length)
  expect(() => decodeFrame(frame)).toThrow(/unused part/)
})

it("applyOps rejects splice/move { after } objects with extra keys", () => {
  const state = { list: [{ id: "a" }, { id: "b" }] }
  expect(() =>
    applyOps(state, [
      {
        kind: "splice",
        path: ["list"],
        index: { after: { id: "a" }, extra: 1 } as unknown as { after: { id: string } },
        deleteCount: 0,
        inserts: [{ id: "c" }],
      },
    ])
  ).toThrow(/invalid splice/)
})
