import { expect, it } from "vitest"
import { Outbox } from "../../src/doc/outbox"
import type { Rules } from "../../src/doc/rules"
import { encodeTx } from "../../src/encoding/codec"

// A hidden tx (one the head may cover) whose author the store has not been asked about may be
// in the log: no reason to discard it holds until the store has answered (algorithm.md
// section 4), and those authors are asked about first.

type State = { n: number }

function emitHidden(outbox: Outbox<State>, client: string) {
  const tx = { client, seq: 1, ops: [{ kind: "set", path: [], key: "n", value: 1 }], ver: 1 }
  const state = { n: 0 }
  outbox.emit({
    tx: tx as never,
    bytes: encodeTx(tx as never),
    baseIndex: 0,
    before: state,
    after: state,
    resolvedOps: [],
    inverseOps: [],
    failure: null,
    unresolved: true,
    sent: true,
  })
}

const everyTxOutdated = { isOutdated: () => true } as unknown as Rules<State>

it("does not discard a hidden tx whose author the store was not asked about", () => {
  const outbox = new Outbox<State>()
  emitHidden(outbox, "a")
  expect(outbox.classify(everyTxOutdated, false, [], 1_000_000).size).toBe(0)
  expect(outbox.classify(everyTxOutdated, true, [], 1_000_000).size).toBe(0)

  outbox.setNoReceipt("a")
  expect([...outbox.classify(everyTxOutdated, true, [], 1_000_000).values()]).toEqual([
    "outdatedVersion",
  ])
  expect([...outbox.classify(everyTxOutdated, false, [], 1_000_000).values()]).toEqual(["readOnly"])
})

it("asks first about hidden authors it has not asked about yet", () => {
  const outbox = new Outbox<State>()
  // more hidden authors already answered than one sync can ask about
  for (let i = 0; i < 1001; i++) {
    emitHidden(outbox, `asked${i}`)
    outbox.setNoReceipt(`asked${i}`)
  }
  emitHidden(outbox, "unasked")
  const clients = outbox.syncClients(1000)
  expect(clients).toHaveLength(1000)
  expect(clients[0]).toBe("unasked")
})
