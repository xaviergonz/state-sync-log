import { expect, it } from "vitest"
import { applyOpsCopyOnWrite } from "../../src/ops/applyOps"
import { isWide, plainOf, WIDE_FROM } from "../../src/ops/wideObject"

it("plainOf never leaks a nested wide proxy when its parent crosses WIDE_FROM", () => {
  const child: Record<string, number> = {}
  for (let i = 0; i < WIDE_FROM; i++) child[`c${i}`] = i
  const parent: Record<string, unknown> = { child }
  // 1 key short of WIDE_FROM (including "child")
  for (let i = 0; i < WIDE_FROM - 2; i++) parent[`p${i}`] = i

  // Tx 1: mutate child -> child becomes a WideObject; parent (1023 keys) stays plain holder
  const r1 = applyOpsCopyOnWrite(
    parent,
    [{ kind: "set", path: ["child"], key: "c0", value: 99 }],
    true,
    true
  )
  expect(isWide(r1.state.child as object)).toBe(true)

  // Tx 2: add 1 key to parent -> parent grows to 1024 keys (still plain holder)
  const r2 = applyOpsCopyOnWrite(
    r1.state,
    [{ kind: "set", path: [], key: "extra1", value: 1 }],
    true,
    true
  )

  // Tx 3: mutate parent (now 1024 keys) -> parent becomes a WideObject wrapping r2.state
  const r3 = applyOpsCopyOnWrite(
    r2.state,
    [{ kind: "set", path: [], key: "extra2", value: 2 }],
    true,
    true
  )
  expect(isWide(r3.state)).toBe(true)

  const plain = plainOf(r3.state)
  expect(isWide(plain)).toBe(false)
  expect(isWide(plain.child as object)).toBe(false)
  expect((plain.child as Record<string, number>).c0).toBe(99)
})
