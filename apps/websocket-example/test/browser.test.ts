import { type Browser, chromium } from "playwright-core"
import { createServer, type ViteDevServer } from "vite"
import { afterAll, beforeAll, expect, it } from "vitest"
import { startServer } from "../src/server"

// The page in a real browser: the Chrome installed on this machine, headless. Skipped where
// there is none. SCREENSHOT=<path> keeps a picture of the two users.

let browser: Browser | undefined
let vite: ViteDevServer
let server: Awaited<ReturnType<typeof startServer>>

beforeAll(async () => {
  try {
    browser = await chromium.launch({ channel: "chrome", headless: true })
  } catch {
    return
  }
  server = await startServer(0)
  vite = await createServer({ root: `${__dirname}/..`, server: { port: 0 }, logLevel: "silent" })
  await vite.listen()
}, 30_000)

afterAll(async () => {
  await browser?.close()
  await vite?.close()
  await server?.close().catch(() => {})
})

it("two users share a list in the browser, and it opens again without the server", async (test) => {
  if (!browser) return test.skip()
  const pageUrl = `${vite.resolvedUrls!.local[0]}?server=localhost:${server.port}`

  // windows of different widths: the list sits in a centred column, at a different x in each
  const alice = await (
    await browser.newContext({ viewport: { width: 1200, height: 800 } })
  ).newPage()
  const errors: string[] = []
  alice.on("pageerror", (error) => errors.push(String(error)))
  await alice.goto(pageUrl)
  await alice.waitForFunction(
    () => document.querySelector("#status")?.textContent === "alice · live"
  )
  const docId = new URL(alice.url()).hash

  for (const text of ["buy bread", "call mum"]) {
    await alice.fill("#text", text)
    await alice.click("button")
  }
  await expect.poll(() => alice.locator("li").allTextContents()).toEqual(["buy bread", "call mum"])

  // bob is a reader, in a browser of his own
  const bob = await (await browser.newContext({ viewport: { width: 600, height: 800 } })).newPage()
  bob.on("pageerror", (error) => errors.push(String(error)))
  await bob.goto(`${pageUrl}&user=bob${docId}`)
  await expect.poll(() => bob.locator("li").allTextContents()).toEqual(["buy bread", "call mum"])
  expect(await bob.locator("#form").isHidden()).toBe(true)
  expect(await bob.locator("#status").textContent()).toBe("bob · live")

  // where alice has the pointer, on bob's page and not on hers
  await alice.mouse.move(120, 80)
  await expect.poll(() => bob.locator(".cursor").allTextContents()).toEqual(["alice"])
  expect(await alice.locator(".cursor").count()).toBe(0)

  // over the same point of the same todo for bob, though his window is narrower
  const callMumAt = async (page: typeof alice) =>
    (await page.locator("li", { hasText: "call mum" }).boundingBox())!
  const aliceTodo = await callMumAt(alice)
  const pointer = { x: aliceTodo.x + 30, y: aliceTodo.y + 5 }
  await alice.mouse.move(pointer.x, pointer.y)
  const bobTodo = await callMumAt(bob)
  const cursorOverTodo = async () => {
    const cursor = (await bob.locator(".cursor").boundingBox())!
    return { x: Math.round(cursor.x - bobTodo.x), y: Math.round(cursor.y - bobTodo.y) }
  }
  await expect.poll(cursorOverTodo).toEqual({ x: 30, y: 5 })

  // one element per peer, moved in place, however often the pointer moves
  const cursorElement = await bob.locator(".cursor").elementHandle()
  for (let i = 1; i <= 5; i++) await alice.mouse.move(pointer.x + 10 * i, pointer.y)
  await expect.poll(cursorOverTodo).toEqual({ x: 80, y: 5 })
  expect(await bob.locator(".cursor").count()).toBe(1)
  expect(await cursorElement!.evaluate((element) => element.isConnected)).toBe(true)

  // the pointer leaves alice's page: her cursor goes away for bob
  await alice.evaluate(() =>
    document.documentElement.dispatchEvent(new PointerEvent("pointerleave"))
  )
  await expect.poll(() => bob.locator(".cursor").count()).toBe(0)
  await alice.mouse.move(pointer.x, pointer.y)
  await expect.poll(() => bob.locator(".cursor").allTextContents()).toEqual(["alice"])

  await alice.locator("li", { hasText: "buy bread" }).click()
  const struck = () =>
    bob
      .locator("li")
      .evaluateAll((items) =>
        items
          .filter((item) => (item as HTMLElement).style.textDecoration !== "")
          .map((item) => item.textContent)
      )
  await expect.poll(struck).toEqual(["buy bread"])

  // a right click edits a text, through a prompt
  alice.once("dialog", (dialog) => dialog.accept("call mum tonight"))
  await alice.locator("li", { hasText: "call mum" }).click({ button: "right" })
  await expect
    .poll(() => bob.locator("li").allTextContents())
    .toEqual(["buy bread", "call mum tonight"])

  // the rule runs in the page: nothing is sent
  await alice.fill("#text", "   ")
  await alice.click("button")
  await expect.poll(() => alice.locator("#message").textContent()).toBe("That text is not valid")

  if (process.env.SCREENSHOT) {
    await alice.screenshot({ path: `${process.env.SCREENSHOT}-alice.png` })
    await bob.screenshot({ path: `${process.env.SCREENSHOT}-bob.png` })
  }

  // the server goes away: the page opens from IndexedDB, and edits wait in the outbox
  await expect.poll(() => alice.locator("#disk").textContent()).toBe("kept on this device")
  await server.close()
  await alice.reload()
  await expect
    .poll(() => alice.locator("li").allTextContents())
    .toEqual(["buy bread", "call mum tonight"])
  await alice.fill("#text", "written offline")
  await alice.click("button")
  await expect.poll(() => alice.locator("li").count()).toBe(3)
  await expect.poll(() => alice.locator("#status").textContent()).toBe("alice · saving…")
  await expect.poll(() => alice.locator("#disk").textContent()).toBe("kept on this device")
  await alice.reload()
  await expect
    .poll(() => alice.locator("li").allTextContents())
    .toEqual(["buy bread", "call mum tonight", "written offline"])
  if (process.env.SCREENSHOT)
    await alice.screenshot({ path: `${process.env.SCREENSHOT}-offline.png` })

  expect(errors).toEqual([])
}, 60_000)
