import { expect, it } from "vitest"
import { Outbox } from "../../src/doc/outbox"
import { encodeTx } from "../../src/encoding/codec"

type State = { n: number }

function emit(outbox: Outbox<State>, options: { unresolved: boolean; unfixed: boolean }) {
  const tx = outbox.next([{ kind: "set", path: [], key: "n", value: 1 }], 1)
  const state = { n: 0 }
  outbox.emit({
    tx,
    bytes: encodeTx(tx),
    baseIndex: 0,
    before: state,
    after: state,
    resolvedOps: [],
    inverseOps: [],
    failure: null,
    unresolved: options.unresolved,
    sent: false,
    revisable: options.unfixed
      ? { revise: () => [], final: null, failed: () => {}, fixed: false, stamp: 0 }
      : undefined,
  })
}

it("a revisable tx that is not fixed stops a send even while it is hidden", () => {
  const outbox = new Outbox<State>()
  emit(outbox, { unresolved: true, unfixed: true })
  emit(outbox, { unresolved: false, unfixed: false })
  expect(outbox.nextBatch(10, 1_000_000)).toEqual([])
})

it("a hidden tx that is not revisable does not stop the ones after it", () => {
  const outbox = new Outbox<State>()
  emit(outbox, { unresolved: true, unfixed: false })
  emit(outbox, { unresolved: false, unfixed: false })
  expect(outbox.nextBatch(10, 1_000_000).map(({ tx }) => tx.seq)).toEqual([2])
})
