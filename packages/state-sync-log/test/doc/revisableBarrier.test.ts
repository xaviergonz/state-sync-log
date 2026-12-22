import { expect, it } from "vitest"
import { Outbox } from "../../src/doc/outbox"
import { encodeTx } from "../../src/encoding/codec"

type State = { n: number }

function emit(outbox: Outbox<State>, options: { hidden: boolean; unfixed: boolean }) {
  const tx = outbox.next([{ kind: "set", path: [], key: "n", value: 1 }], 1)
  const state = { n: 0 }
  outbox.emit({
    tx,
    bytes: encodeTx(tx),
    baseIndex: 0,
    placement: { kind: "applied", before: state, after: state, resolvedOps: [], inverseOps: [] },
    sent: false,
    revisable: options.unfixed
      ? { revise: () => [], failed: () => {}, stage: { kind: "revising" as const }, stamp: 0 }
      : undefined,
  })
  if (options.hidden) outbox.hide(outbox.pending.at(-1)!, state)
}

it("a revisable tx that is not fixed stops a send even while it is hidden", () => {
  const outbox = new Outbox<State>()
  emit(outbox, { hidden: true, unfixed: true })
  emit(outbox, { hidden: false, unfixed: false })
  expect(outbox.nextBatch(10, 1_000_000)).toEqual([])
})

it("a hidden tx that is not revisable does not stop the ones after it", () => {
  const outbox = new Outbox<State>()
  emit(outbox, { hidden: true, unfixed: false })
  emit(outbox, { hidden: false, unfixed: false })
  expect(outbox.nextBatch(10, 1_000_000).map(({ tx }) => tx.seq)).toEqual([2])
})
