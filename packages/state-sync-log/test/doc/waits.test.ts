import { readdirSync, readFileSync } from "node:fs"
import { expect, it } from "vitest"

// The document waits for nothing: it is a set of synchronous handlers, and what takes time is
// asked of a driver (src/doc/drivers.ts, `Inputs.call` among them), which calls one of them
// when it is answered. An
// `await`, or a promise chained, in the document itself is a place where a document that has
// stopped could go on as if it had not, with a state that changed under it.
//
// The exceptions are the faces that return a promise of their own to the application: `load`
// and `loader`, which wait (in `whenLoaded`) for the document to say that it has loaded, and
// `commit`, which waits for the txs to be decided and for the commit in course to end.

const source = readFileSync(new URL("../../src/doc/StateSyncLogDoc.ts", import.meta.url), "utf8")
/** The class itself, without its comments: what comes before it is types. */
const code = source
  .slice(source.indexOf("export class StateSyncLogDoc"))
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "")

/** The source of a method of the class, from its signature to its closing brace. */
function method(signature: string): string {
  const start = code.indexOf(signature)
  expect(start, signature).toBeGreaterThan(-1)
  const end = code.indexOf("\n  }\n", start)
  return code.slice(start, end)
}

const faces = [
  method("  static async load<"),
  method("  private static async whenLoaded<"),
  method("  readonly commit = async ("),
]
const rest = faces.reduce((left, face) => left.replace(face, ""), code)

it("only `load`, `whenLoaded` and `commit` are asynchronous", () => {
  expect(rest.match(/\basync\b/g) ?? []).toEqual([])
  expect(rest.match(/\bawait\b/g) ?? []).toEqual([])
})

it("no promise is chained in the document", () => {
  expect(code.match(/\.(then|catch|finally)\(/g) ?? []).toEqual([])
})

it("the faces wait only for what the document settles itself", () => {
  const awaits = faces.flatMap((face) =>
    [...face.matchAll(/\bawait\s+([^\n]*)/g)].map((match) => match[1])
  )
  expect(awaits).toEqual([
    // `whenLoaded`: settled by `loadDone` or `failLoad`
    "new Promise<void>((resolve, reject) => {",
    // `commit`: the txs emitted so far are decided (`statusMayHaveChanged`, `end`)
    "this.whenDecided(this.outbox.lastOrder)",
    // `commit`: offline, until the document is up to date again or has ended (the same)
    "this.whenDecided(-1)",
    // `commit`: the commit, or the read, in course has ended (`Commits.end`, `readEnded`, `end`)
    "new Promise<boolean>((resolve) => {",
  ])
})

/**
 * The calls of `code` to the connection or the disk that are not made by the drivers: the
 * ones the document makes are the `run` of `Inputs.call`, which waits for them. Subscribing is
 * not a call that is waited for.
 */
const directCalls = (code: string) =>
  code
    .replace(/\(args\) => this\.connection\.\w+\(args\),/g, "")
    .match(/\b(connection|persistence)\.(?!subscribe\b|docId\b)\w+\(/g) ?? []

it("nothing but the drivers calls the connection or the disk", () => {
  expect(directCalls(code)).toEqual([])
})

// The parts the document is made of are held to the same: every file of `src/doc` but the
// document itself, whose faces are looked at above, and the drivers, which are what waits.
const skipped = new Set(["StateSyncLogDoc.ts", "drivers.ts"])
const parts = readdirSync(new URL("../../src/doc/", import.meta.url))
  .filter((name) => name.endsWith(".ts") && !skipped.has(name))
  .map((name) => ({
    name,
    code: readFileSync(new URL(`../../src/doc/${name}`, import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, ""),
  }))

it("the parts of the document wait for nothing and call nothing either", () => {
  expect(parts.length).toBeGreaterThan(3)
  for (const { name, code } of parts) {
    const waits = code.match(/\basync\b|\bawait\b|\.(then|catch|finally)\(/g) ?? []
    expect([name, waits, directCalls(code)]).toEqual([name, [], []])
  }
})
