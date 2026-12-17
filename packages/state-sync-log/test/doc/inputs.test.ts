import { expect, it } from "vitest"
import { Inputs } from "../../src/doc/drivers"

// What a handler asks the drivers for starts when it returns, in the order it was asked, and
// each call goes whole (made and sent) before the next one is made.

it("starts the calls asked inside one input in order, each one whole", () => {
  const inputs = new Inputs()
  const log: string[] = []
  const call = (name: string) =>
    inputs.call(
      () => {
        log.push(`make ${name}`)
        return name
      },
      (made) => {
        log.push(`run ${made}`)
      },
      () => {}
    )
  inputs.handle(() => {
    call("a")
    call("b")
    inputs.after(() => log.push("after"))
    log.push("handled")
  })
  expect(log).toEqual(["handled", "make a", "run a", "make b", "run b", "after"])
})

it("makes a call asked while another one is made after that one has gone", () => {
  const inputs = new Inputs()
  const log: string[] = []
  inputs.handle(() => {
    inputs.call(
      () => {
        inputs.after(() => log.push("asked in make"))
        return 1
      },
      () => {
        log.push("run")
      },
      () => {}
    )
  })
  expect(log).toEqual(["run", "asked in make"])
})
