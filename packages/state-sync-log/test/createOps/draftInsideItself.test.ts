import { describe, expect, it } from "vitest"
import { createOps } from "../../src/createOps/createOps"
import { keyedList } from "../../src/createOps/keyedList"
import { applyOps } from "../../src/ops/applyOps"
import { jsonCopy } from "../utils"

// A state is a tree: a draft cannot hold itself, nor be held by something it holds. Putting one
// there throws before anything is recorded, so a recipe that catches it has changed nothing.

type Node = { id: string; subs: Node[]; child?: Node; back?: Node; x?: Node; wrap?: Node }
const node = (id: string, extra: Partial<Node> = {}): Node => ({ id, subs: [], ...extra })

/** The recipe throws at `put`, and has recorded nothing by then. */
function expectRefused<T extends object>(
  base: T,
  recipe: (d: T, put: (edit: () => void) => void) => void
) {
  let refused = 0
  const { nextState, ops } = createOps(jsonCopy(base), (d) => {
    recipe(d as T, (edit) => {
      let error: unknown
      try {
        edit()
      } catch (thrown) {
        error = thrown
      }
      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain("inside itself")
      refused++
    })
  })
  expect(refused).toBe(1)
  // what was recorded before the refusal applies, and gives the state the recipe left
  expect(jsonCopy(applyOps(jsonCopy(base), ops))).toStrictEqual(jsonCopy(nextState))
  return { nextState, ops }
}

describe("a draft put inside itself", () => {
  it("throws when pushed to a list of its own", () => {
    const { ops } = expectRefused({ h: node("h") }, (d, put) => {
      put(() => d.h.subs.push(d.h))
    })
    expect(ops).toStrictEqual([])
  })

  it("throws when unshifted, spliced or set into a list of its own", () => {
    for (const insert of [
      (h: Node) => h.subs.unshift(h),
      (h: Node) => h.subs.splice(0, 0, h),
      (h: Node) => (h.subs[0] = h),
      (h: Node) => (h.subs[1] = h),
      (h: Node) => h.subs.fill(h),
      (h: Node) => keyedList(h.subs, "id").insertBefore("s", h),
    ]) {
      const { ops } = expectRefused({ h: node("h", { subs: [node("s")] }) }, (d, put) => {
        put(() => insert(d.h))
      })
      expect(ops).toStrictEqual([])
    }
  })

  it("throws when set as a property of itself, the root too", () => {
    expectRefused({ h: node("h") }, (d, put) => {
      put(() => (d.h.child = d.h))
    })
    expectRefused({ h: node("h") } as { h: Node; self?: unknown }, (d, put) => {
      put(() => (d.self = d))
    })
  })

  it("throws when what holds it by now is put under it", () => {
    expectRefused({ child: node("c") as Node | undefined, host: node("host") }, (d, put) => {
      const c = d.child!
      delete d.child
      d.host.child = c
      put(() => (c.back = d.host))
    })
  })

  it("throws when what holds it by now is put in a list under it", () => {
    expectRefused({ a: node("a", { child: node("c") }), b: node("b") }, (d, put) => {
      const child = d.a.child!
      delete d.a.child
      d.b.x = child
      put(() => child.subs.push(d.b))
    })
  })

  it("throws when two drafts would hold each other", () => {
    expectRefused({ h: node("h"), h2: node("h2") }, (d, put) => {
      const { h, h2 } = d
      h.subs.push(h2)
      put(() => h2.subs.push(h))
    })
  })

  it("copies a plain object that holds the draft", () => {
    const base = { h: node("h") }
    const { nextState, ops } = createOps(jsonCopy(base), (d) => {
      d.h.subs.push({ id: "w", subs: [], wrap: d.h })
    })
    expect(nextState.h.subs).toStrictEqual([{ id: "w", subs: [], wrap: node("h") }])
    expect(jsonCopy(applyOps(jsonCopy(base), ops))).toStrictEqual(jsonCopy(nextState))
  })

  it("lets a draft into a list that was its own before the recipe moved the list away", () => {
    const base = { h: node("h", { subs: [node("s")] }), box: {} as { list?: Node[] } }
    const { nextState, ops } = createOps(jsonCopy(base), (d) => {
      const { h } = d
      const s = h.subs
      h.subs = []
      d.box.list = s
      s.push(h)
      // and the list still records what is written to it
      s[0].id = "s2"
    })
    expect(jsonCopy(nextState)).toStrictEqual({
      h: node("h"),
      box: { list: [node("s2"), node("h")] },
    })
    expect(jsonCopy(applyOps(jsonCopy(base), ops))).toStrictEqual(jsonCopy(nextState))
  })
})

it("throws when drafts of two recordings, one inside the other, are put inside each other", () => {
  let message = ""
  createOps({ a: {} as Record<string, unknown> }, (outer) => {
    createOps({ b: {} as Record<string, unknown> }, (inner) => {
      outer.a.child = inner.b
      try {
        inner.b.back = outer.a
      } catch (error) {
        message = (error as Error).message
      }
      // the draft of the inner recording does not outlive it
      delete outer.a.child
    })
  })
  expect(message).toContain("A draft cannot be put inside itself")
})
