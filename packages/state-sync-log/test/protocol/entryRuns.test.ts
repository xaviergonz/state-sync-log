import { describe, expect, it } from "vitest"
import { decodeFrame } from "../../src/encoding/frame"
import {
  decodeMessage,
  encodeMessage,
  encodeProtocolFrame,
  PROTOCOL,
} from "../../src/protocol/wire"

const headerOf = (frame: Uint8Array) => {
  const length = new DataView(frame.buffer, frame.byteOffset).getUint32(0)
  return JSON.parse(new TextDecoder().decode(frame.subarray(4, 4 + length)))
}

function rawFrame(header: unknown, ...parts: Uint8Array[]): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header))
  const size = parts.reduce((sum, part) => sum + part.length, 0)
  const frame = new Uint8Array(4 + json.length + size)
  new DataView(frame.buffer).setUint32(0, json.length)
  frame.set(json, 4)
  let offset = 4 + json.length
  for (const part of parts) {
    frame.set(part, offset)
    offset += part.length
  }
  return frame
}

const entry = (index: number, size = 2, client = "w", seq = index) => ({
  index,
  client,
  seq,
  bytes: new Uint8Array(size).fill(index),
})

describe("entries travel as a run", () => {
  it("writes a list of entries as the first index, how many they are and one part each", () => {
    const entries = [entry(7), entry(8), entry(9)]
    const frame = encodeProtocolFrame({ entries, headVersion: 3 })
    expect(headerOf(frame)).toEqual({
      v: PROTOCOL,
      p: [2, 2, 2],
      m: { entries: { $e: [7, 0, 3], $w: ["w", 7, 3] }, headVersion: 3 },
    })
    expect(decodeFrame(frame)).toEqual({ entries, headVersion: 3 })
  })

  it("says who wrote them once for each stretch of one writer with numbers that follow", () => {
    const entries = [
      entry(1, 1, "a", 4),
      entry(2, 1, "a", 5),
      entry(3, 1, "b/ü", 1),
      // the same writer again, and one whose numbers do not follow
      entry(4, 1, "a", 6),
      entry(5, 1, "a", 9),
      entry(6, 1, "__proto__", 1),
    ]
    const frame = encodeProtocolFrame(entries)
    expect(headerOf(frame).m).toEqual({
      $e: [1, 0, 6],
      $w: ["a", 4, 2, "b/ü", 1, 1, "a", 6, 1, "a", 9, 1, "__proto__", 1, 1],
    })
    expect(decodeFrame(frame)).toEqual(entries)
  })

  it("carries a push and the answer to a read, with parts before and after the run", () => {
    const entries = [entry(1), entry(2), entry(3)]
    const push = {
      type: "push" as const,
      docId: "d",
      push: { kind: "entries" as const, entries, headVersion: 1, incarnation: "i" },
    }
    expect(decodeMessage(encodeMessage(push))).toEqual(push)
    const before = new Uint8Array([1])
    const after = new Uint8Array([2, 2])
    const value = { before, read: { entries, headVersion: 1, more: true }, after }
    expect(decodeFrame(encodeProtocolFrame(value))).toEqual(value)
  })

  it("sends as any other list one that is not a run of a log", () => {
    const lists = [
      // a gap, an index that goes back
      [entry(1), entry(3)],
      [entry(2), entry(1)],
      // not entries
      [{ index: 1, client: "w", seq: 1, bytes: new Uint8Array(1), more: 1 }],
      [{ index: 1, bytes: new Uint8Array(1) }],
      [{ index: 1, client: 1, seq: 1, bytes: new Uint8Array(1) }],
      [{ index: 1, client: "w", seq: -1, bytes: new Uint8Array(1) }],
      [{ index: 1, client: "w", seq: 1 }],
      [],
    ]
    for (const list of lists) {
      const frame = encodeProtocolFrame(list)
      expect(JSON.stringify(headerOf(frame))).not.toContain("$e")
      expect(decodeFrame(frame)).toEqual(list)
    }
  })

  it("refuses a run that is malformed, or that takes a part twice", () => {
    const part = new Uint8Array([7])
    const $w = ["w", 1, 1]
    const bad = [
      { p: [1], m: { $e: [1, 0], $w } },
      { p: [1], m: { $e: [1, 0, 1, 1], $w } },
      { p: [1], m: { $e: [1, 1, 1], $w } },
      { p: [1], m: { $e: [1, 0, -1], $w } },
      { p: [1], m: { $e: [1, 0, 0], $w } },
      { p: [1], m: { $e: [1, 0, 2], $w } },
      { p: [1], m: { $e: [1.5, 0, 1], $w } },
      { p: [1], m: { $e: "no", $w } },
      { p: [1], m: [{ $e: [1, 0, 1], $w }, { $b: 0 }] },
      {
        p: [1],
        m: [
          { $e: [1, 0, 1], $w },
          { $e: [2, 0, 1], $w },
        ],
      },
      // writers that are not, or that are not as many as the entries
      { p: [1], m: { $e: [1, 0, 1], $w: "no" } },
      { p: [1], m: { $e: [1, 0, 1], $w: ["w", 1] } },
      { p: [1], m: { $e: [1, 0, 1], $w: [] } },
      { p: [1], m: { $e: [1, 0, 1], $w: ["w", 1, 2] } },
      { p: [1], m: { $e: [1, 0, 1], $w: ["w", 1, 0, "w", 1, 1] } },
      { p: [1], m: { $e: [1, 0, 1], $w: [1, 1, 1] } },
      { p: [1], m: { $e: [1, 0, 1], $w: ["w", -1, 1] } },
    ]
    for (const header of bad) {
      expect(() => decodeFrame(rawFrame({ v: PROTOCOL, ...header }, part))).toThrow()
    }
    // the same run, well formed
    expect(decodeFrame(rawFrame({ v: PROTOCOL, p: [1], m: { $e: [1, 0, 1], $w } }, part))).toEqual([
      { index: 1, client: "w", seq: 1, bytes: part },
    ])
  })

  it("costs a few bytes for each entry over its own", () => {
    const entries = Array.from({ length: 400 }, (_, i) =>
      // one session writing: its id travels once, and no longer in the bytes of each entry
      entry(1000 + i, 74, "0123456789abcdefghijk", 1 + i)
    )
    const read = encodeMessage({ type: "result", id: 1, value: { entries, headVersion: 9 } })
    expect((read.length - 400 * 74) / 400).toBeLessThan(8)
    const push = encodeMessage({
      type: "push",
      docId: "0123456789abcdefghijk",
      push: { kind: "entries", entries: [entries[0]], headVersion: 9, incarnation: "i" },
    })
    expect(push.length - 74).toBeLessThan(125)
  })
})
