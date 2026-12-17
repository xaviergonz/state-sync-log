import { expect, it } from "vitest"
import { StateSyncLogDoc } from "../../src/index"
import { appendArgs, createTestStore, rawEntry, settle } from "../utils"

type State = { n: number | null; ok?: boolean }

it("decides an entry with a number out of the value domain the same in every client", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { n: 0 } satisfies State })
  const load = () =>
    StateSyncLogDoc.load<State>({
      connection: storeDoc.createConnection(),
      autoCommit: false,
    })

  // a replays the log
  const a = await load()
  // 1e400 is valid JSON, and JSON.parse reads it as Infinity
  await storeDoc
    .createConnection()
    .append(
      await appendArgs(
        store,
        [rawEntry([{ kind: "set", path: [], key: "n", value: "$raw0" }], ["1e400"])],
        undefined,
        { client: "other", firstSeq: 1 }
      )
    )
  await settle()
  await a.commit()

  // b starts from the head a registered
  const b = await load()
  expect(b.getStatus().uncommittedEntries).toBe(0)

  // an edit that both have to decide
  await storeDoc.createConnection().append(
    await appendArgs(
      store,
      [
        rawEntry([
          { kind: "expect", path: ["n"], value: 0 },
          { kind: "set", path: [], key: "ok", value: true },
        ]),
      ],
      undefined,
      { client: "other", firstSeq: 2 }
    )
  )
  await settle()

  expect(a.getStatus().stopped).toBe(null)
  expect(b.getStatus().stopped).toBe(null)
  // the number is refused by both, and the edit after it applies in both
  expect(a.getSyncedState()).toStrictEqual({ n: 0, ok: true })
  expect(a.getSyncedState()).toStrictEqual(b.getSyncedState())
})
