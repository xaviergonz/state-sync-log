import { expect, it } from "vitest"
import { applyOps, type StateSyncLogApplyTx } from "../../src/index"
import { type State, setupTabs } from "../localPersistence/otherTabs"
import { jsonCopy } from "../utils"

// A hidden tx (one the head may cover, algorithm.md section 6) is placed nowhere: the mirror of
// `applyTx` is never told of it, so it is never reverted from it either, until it is shown and
// applied like any other.

/** A mirror of the view that notes each call, and each apply or revert out of step. */
function createMirror() {
  const mirror = {
    state: null as State | null,
    calls: [] as string[],
    outOfStep: [] as string[],
    applyTx: {
      reset(state) {
        mirror.calls.push("reset")
        mirror.state = jsonCopy(state)
      },
      apply(ops, { previous }) {
        mirror.calls.push(`apply ${JSON.stringify(ops)}`)
        if (JSON.stringify(mirror.state) !== JSON.stringify(previous)) {
          mirror.outOfStep.push("apply")
        }
        mirror.state = applyOps(jsonCopy(previous), ops)
      },
      revert(inverseOps, { previous, candidate }) {
        mirror.calls.push(`revert ${JSON.stringify(inverseOps)}`)
        if (JSON.stringify(mirror.state) !== JSON.stringify(candidate)) {
          mirror.outOfStep.push("revert")
        }
        mirror.state = jsonCopy(previous)
      },
    } satisfies StateSyncLogApplyTx<State>,
  }
  return mirror
}

it("does not revert from the mirror a hidden tx while it reads entries", async () => {
  const { open, add, addElsewhere, commitElsewhere, close, sendAndLeaveInOutbox } =
    await setupTabs()
  const idle = await open()
  await sendAndLeaveInOutbox("b")
  // a head that covers it is on disk, and "x" is in the log after it
  await commitElsewhere()
  await idle.doc.whenSynced()
  await close(idle.doc)
  await addElsewhere("x")

  const mirror = createMirror()
  const session = await open(false, true, mirror.applyTx)
  expect(session.doc.getStatus()).toMatchObject({ pendingTxs: 1, hiddenTxs: 1 })
  add(session.doc, "c")
  mirror.calls = []

  // the store says the head covers "b", whose entry is behind the cursor, and "x" is read
  // with "c" taken off the view and put back
  session.connection.setOnline(true)
  await session.doc.whenSynced()
  expect(session.doc.getState().items).toEqual(["b", "x", "c"])
  // "c" is the only one reverted, and nothing is reverted with no ops
  const reverts = mirror.calls.filter((call) => call.startsWith("revert"))
  expect(reverts).toHaveLength(1)
  expect(reverts[0]).toContain('"removed":["c"]')
  expect(mirror.outOfStep).toEqual([])
  expect(mirror.state).toEqual(jsonCopy(session.doc.getState()))
})

it("applies a hidden tx to the mirror once it is shown, with nothing reverted before it", async () => {
  const { open, add, commitElsewhere, close } = await setupTabs()
  const idle = await open()
  // another tab leaves "b", which it never sent
  const editor = await open(false)
  add(editor.doc, "b")
  await close(editor.doc)
  await commitElsewhere("x")
  await idle.doc.whenSynced()
  await close(idle.doc)

  const mirror = createMirror()
  const session = await open(false, true, mirror.applyTx)
  expect(session.doc.getStatus()).toMatchObject({ pendingTxs: 1, hiddenTxs: 1 })
  add(session.doc, "c")
  mirror.calls = []

  // the store has nothing of the author of "b": it is shown, under "c"
  session.connection.setOnline(true)
  await session.doc.whenSynced()
  expect(session.doc.getState().items).toEqual(["x", "b", "c"])
  // the view is set again from the synced state, and "b" applied to it for the first time
  expect(mirror.calls).toEqual([
    "reset",
    expect.stringContaining('"inserts":["b"]'),
    expect.stringContaining('"inserts":["c"]'),
  ])
  expect(mirror.outOfStep).toEqual([])
  expect(mirror.state).toEqual(jsonCopy(session.doc.getState()))
})
