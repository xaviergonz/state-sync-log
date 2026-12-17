import { expect, it } from "vitest"
import { applyOps, type StateSyncLogApplyTx } from "../../src/index"
import { createUndoManager, type StateSyncLogUndoFailure } from "../../src/undo"
import { jsonCopy, settle } from "../utils"
import { initialTasks, openStore, type Tasks } from "./helpers"

/** A mirror of the view that notes each apply or revert that finds it out of step. */
function createMirror() {
  const mirror = {
    state: null as Tasks | null,
    outOfStep: [] as string[],
    resets: 0,
    applyTx: {
      reset(state) {
        mirror.resets++
        mirror.state = jsonCopy(state)
      },
      apply(ops, { previous }) {
        if (JSON.stringify(mirror.state) !== JSON.stringify(previous)) {
          mirror.outOfStep.push("apply")
        }
        mirror.state = applyOps(jsonCopy(previous), ops)
      },
      revert(_inverseOps, { previous, candidate }) {
        if (JSON.stringify(mirror.state) !== JSON.stringify(candidate)) {
          mirror.outOfStep.push("revert")
        }
        mirror.state = jsonCopy(previous)
      },
    } satisfies StateSyncLogApplyTx<Tasks>,
  }
  return mirror
}

it("an undo whose edit a head covers, with no outcome of its own, keeps an applyTx mirror in step", async () => {
  const env = await openStore<Tasks>(initialTasks())
  const mirror = createMirror()
  const ana = await env.open({ applyTx: mirror.applyTx })
  const luis = await env.open()
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))

  // Ana's edit gets to the log, but she never hears so, and undoes it offline
  ana.line.loseNextAppendAnswer()
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  await settle()
  ana.line.setOnline(false)
  expect(undo.undo().kind).toBe("applied")
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  // a head that covers her edit is all that tells her what became of it
  await luis.doc.commit()
  const resets = mirror.resets
  ana.line.setOnline(true)
  await ana.doc.whenSynced()
  await settle()

  expect(failures.map(({ reason }) => reason)).toEqual(["originalFailed"])
  expect(ana.doc.getState()).toMatchObject({ title: "X", count: 1 })
  expect(mirror.outOfStep).toEqual([])
  expect(mirror.state).toEqual(ana.doc.getState())
  // the jump to the head resets the mirror, and places the undo with its final ops: once
  expect(mirror.resets - resets).toBe(1)
})
