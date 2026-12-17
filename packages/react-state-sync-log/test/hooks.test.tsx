import { act, Component, StrictMode, useEffect, useLayoutEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import {
  check,
  computed,
  draft,
  failValidation,
  isStateSyncLogError,
  lens,
  type StateSyncLogComputed,
  StateSyncLogDoc,
  type StateSyncLogLens,
  StateSyncLogStore,
  update,
} from "state-sync-log"
import { ephemeralState } from "state-sync-log/ephemeral"
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest"
import { useStateSyncLogDoc, useStateSyncLogState, useStateSyncLogStatus } from "../src/index"

type Task = { id: string; title: string; done: boolean }
type Board = { name: string; tasks: Task[] }

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await act(() => root.unmount())
  document.body.replaceChildren()
})

async function render(element: React.ReactNode) {
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  roots.push(root)
  // with what a load brings right after: it has to land inside an `act` too
  const show = (next: React.ReactNode) =>
    act(async () => {
      root.render(next)
      await wait()
    })
  await show(element)
  return { container, root, rerender: show }
}

async function setup() {
  const store = new StateSyncLogStore()
  const create = (name: string) =>
    store.createDoc<Board>({
      initialState: {
        name,
        tasks: [
          { id: "a", title: "bread", done: false },
          { id: "b", title: "milk", done: false },
        ],
      },
    })
  const storeDoc = await create("home")
  const load = () => StateSyncLogDoc.load<Board>({ connection: storeDoc.createConnection() })
  return { store, storeDoc, create, load, doc: await load() }
}

/** Until nothing is left to arrive: each step inside `act`, as what it renders has to be. */
const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 20))
const settle = () => act(wait)
/** `change`, and what it brings from the server afterwards. */
const acting = (change: () => void) =>
  act(async () => {
    change()
    await wait()
  })

/**
 * Runs `body` with `console.error` silenced (its spy is given to `body`), and fails if an error
 * escapes as uncaught meanwhile.
 */
async function silencingErrors(
  body: (errors: MockInstance<typeof console.error>) => Promise<void>
) {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})
  const uncaught: unknown[] = []
  const onUncaught = (error: unknown) => uncaught.push(error)
  process.on("uncaughtException", onUncaught)
  try {
    await body(errors)
    expect(uncaught).toEqual([])
  } finally {
    process.off("uncaughtException", onUncaught)
    errors.mockRestore()
  }
}

describe("useStateSyncLogState", () => {
  it("gives the state, and renders again when it changes", async () => {
    const { doc } = await setup()
    function Name() {
      return <p>{useStateSyncLogState(doc).name}</p>
    }
    const { container } = await render(<Name />)
    expect(container.textContent).toBe("home")
    await acting(() => {
      update(() => {
        draft(doc).name = "office"
      })
    })
    expect(container.textContent).toBe("office")
  })

  it("renders again only when something the selector read is different", async () => {
    const { doc } = await setup()
    let renders = 0
    function Left() {
      renders++
      const left = useStateSyncLogState(doc, (board) =>
        board.tasks.filter((task) => !task.done).map((task) => task.id)
      )
      return <p>{left.join(",")}</p>
    }
    const { container } = await render(<Left />)
    expect(container.textContent).toBe("a,b")
    const before = renders

    await acting(() => {
      update(() => {
        const root = draft(doc)
        root.name = "office"
        root.tasks[0].title = "rye bread"
      })
    })
    expect(renders).toBe(before)

    await acting(() => {
      update(() => {
        draft(doc).tasks[0].done = true
      })
    })
    expect(container.textContent).toBe("b")
    expect(renders).toBe(before + 1)
  })

  it("keeps the value across renders while the deps are the same, and selects again when not", async () => {
    const { doc } = await setup()
    const seen: (Task | undefined)[] = []
    let runs = 0
    function Title({ id, label }: { id: string; label: string }) {
      const task = useStateSyncLogState(
        doc,
        (board) => {
          runs++
          return board.tasks.find((item) => item.id === id)
        },
        [id]
      )
      seen.push(task)
      return (
        <p>
          {label}: {task?.title}
        </p>
      )
    }
    const { container, rerender } = await render(<Title id="a" label="first" />)
    expect(container.textContent).toBe("first: bread")
    const ran = runs

    await rerender(<Title id="a" label="again" />)
    expect(container.textContent).toBe("again: bread")
    expect(runs).toBe(ran)
    expect(seen.at(-1)).toBe(doc.getState().tasks[0])

    await rerender(<Title id="b" label="again" />)
    expect(container.textContent).toBe("again: milk")
  })

  it("follows what `doc.check` says of an edit, which reads the state by itself", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({ initialState: { name: "home", tasks: [] } })
    const doc = await StateSyncLogDoc.load<Board>({
      connection: storeDoc.createConnection(),
      validate: (board) => {
        if (board.tasks.length > 1) failValidation("at most one task")
      },
    })
    const add = (board: Board) => {
      board.tasks.push({ id: `t${board.tasks.length}`, title: "task", done: false })
    }
    let renders = 0
    function Add() {
      renders++
      const allowed = useStateSyncLogState(doc, () => check(() => add(draft(doc))) === null, [])
      return (
        <button type="button" disabled={!allowed} onClick={() => update(() => add(draft(doc)))}>
          add
        </button>
      )
    }
    const { container } = await render(<Add />)
    const button = container.querySelector("button") as HTMLButtonElement
    expect(button.disabled).toBe(false)
    const before = renders

    await acting(() => button.click())
    expect(button.disabled).toBe(true)
    expect(renders).toBe(before + 1)

    await acting(() => {
      update(() => {
        draft(doc).name = "office"
      })
    })
    // asked again, and the answer is the same
    expect(renders).toBe(before + 1)
  })

  it("renders again for a computed value its selector uses only when that value is another one", async () => {
    const { doc } = await setup()
    const open = computed(doc, (board) => board.tasks.filter((task) => !task.done).length)
    let runs = 0
    function Summary() {
      const text = useStateSyncLogState(
        doc,
        (board) => {
          runs++
          return `${board.name}: ${open()}`
        },
        []
      )
      return <p>{text}</p>
    }
    const { container } = await render(<Summary />)
    expect(container.textContent).toBe("home: 2")
    const ran = runs

    await acting(() => {
      update(() => {
        const root = draft(doc)
        root.tasks[0].done = true
        root.tasks.push({ id: "c", title: "eggs", done: false })
      })
    })
    expect(runs).toBe(ran)

    await acting(() => {
      update(() => {
        draft(doc).tasks[1].done = true
      })
    })
    expect(container.textContent).toBe("home: 1")
  })

  it("follows a computed value its selector used when it threw, once it gives a value again", async () => {
    const { doc, create } = await setup()
    const other = await StateSyncLogDoc.load<Board>({
      connection: (await create("other")).createConnection(),
    })
    const byId = computed(other, (board) => new Map(board.tasks.map((task) => [task.id, task])))
    // a name that is not a task makes the selector throw at once
    const strict = (board: Board) => {
      const task = byId().get(board.name)
      if (task === undefined) {
        throw new Error("no such task")
      }
      return task.title
    }
    function StrictTitle() {
      return <p>{useStateSyncLogState(doc, strict, [])}</p>
    }
    await acting(() => {
      update(() => {
        draft(doc).name = "a"
      })
    })
    const { container } = await render(<StrictTitle />)
    expect(container.textContent).toBe("bread")

    // the selector throws on the first change, and the second, before React renders, mends it
    await acting(() => {
      update(() => {
        draft(doc).name = "c"
      })
      update(() => {
        draft(other).tasks.push({ id: "c", title: "eggs", done: false })
      })
    })
    expect(container.textContent).toBe("eggs")

    await acting(() => {
      update(() => {
        draft(other).tasks[2].title = "rye"
      })
    })
    expect(container.textContent).toBe("rye")
  })

  it("lets a parent unmount a child whose selector throws on the state that removes it", async () => {
    const { doc } = await setup()
    function Row({ id }: { id: string }) {
      // throws once the task is gone
      const title = useStateSyncLogState(
        doc,
        (board) => board.tasks.find((task) => task.id === id)!.title,
        [id]
      )
      return <li>{title}</li>
    }
    function List() {
      const ids = useStateSyncLogState(doc, (board) => board.tasks.map((task) => task.id))
      return (
        <ul>
          {ids.map((id) => (
            <Row key={id} id={id} />
          ))}
        </ul>
      )
    }
    const { container } = await render(<List />)
    expect(container.textContent).toBe("breadmilk")

    await silencingErrors(async (errors) => {
      await acting(() => {
        update(() => {
          draft(doc).tasks.shift()
        })
      })
      expect(container.textContent).toBe("milk")
      expect(errors).not.toHaveBeenCalled()
    })
  })

  it("renders the error of a selector that throws on the state it subscribes to", async () => {
    const { doc } = await setup()
    function Row() {
      // the task goes after the render, and before the hook subscribes
      useLayoutEffect(() => {
        update(() => {
          draft(doc).tasks.shift()
        })
      }, [])
      return (
        <p>
          {useStateSyncLogState(doc, (board) => board.tasks.find((task) => task.id === "a")!.title)}
        </p>
      )
    }
    class Boundary extends Component<{ children: React.ReactNode }, { failed: boolean }> {
      state = { failed: false }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      render() {
        return this.state.failed ? <p>failed</p> : this.props.children
      }
    }
    // React 18 also reports an error a boundary catches as a window error: not one that escapes
    const onWindowError = (event: ErrorEvent) => event.preventDefault()
    window.addEventListener("error", onWindowError)
    try {
      await silencingErrors(async () => {
        const { container } = await render(
          <Boundary>
            <Row />
          </Boundary>
        )
        expect(container.textContent).toBe("failed")
      })
    } finally {
      window.removeEventListener("error", onWindowError)
    }
  })

  it("shows what another client changes", async () => {
    const { doc, load } = await setup()
    const other = await load()
    function First() {
      return <p>{useStateSyncLogState(doc, (board) => board.tasks[0].title)}</p>
    }
    const { container } = await render(<First />)
    update(() => {
      draft(other).tasks[0].title = "rye bread"
    })
    await settle()
    expect(container.textContent).toBe("rye bread")
  })
})

describe("useStateSyncLogState over a computed value", () => {
  it("renders again only when what it reads of the item it is given is different", async () => {
    const { doc } = await setup()
    const task = computed(doc, (board) => board.tasks.find((item) => item.id === "b"))
    let renders = 0
    function Title({ of }: { of: StateSyncLogComputed<Task | undefined> }) {
      renders++
      return <p>{useStateSyncLogState(of, (found) => found?.title)}</p>
    }
    const { container } = await render(<Title of={task} />)
    expect(container.textContent).toBe("milk")
    const before = renders

    await acting(() => {
      update(() => {
        const root = draft(doc)
        root.tasks[0].title = "rye bread"
        root.tasks[1].done = true
      })
    })
    expect(renders).toBe(before)

    await acting(() => {
      update(() => {
        draft(doc).tasks[1].title = "oat milk"
      })
    })
    expect(container.textContent).toBe("oat milk")
  })
})

describe("useStateSyncLogState over a lens", () => {
  it("reads and edits the item a component is given, without the document", async () => {
    const { doc } = await setup()
    function Row({ task }: { task: StateSyncLogLens<Task | undefined> }) {
      const title = useStateSyncLogState(task, (found) => found?.title)
      const canFinish = useStateSyncLogState(task, () => check(finish) === null, [task])
      return (
        <button type="button" disabled={!canFinish} onClick={() => update(finish)}>
          {title}
        </button>
      )
    }
    const second = lens(doc, (board) => board.tasks.find((item) => item.id === "b"))
    const finish = () => {
      draft(second).done = true
    }
    const { container } = await render(<Row task={second} />)
    const button = container.querySelector("button") as HTMLButtonElement
    expect(button.textContent).toBe("milk")
    expect(button.disabled).toBe(false)

    await acting(() => button.click())
    expect(doc.getState().tasks[1].done).toBe(true)
    expect(doc.getState().tasks[0].done).toBe(false)

    // gone: nothing to show, and nothing to edit
    await acting(() => {
      update(() => {
        draft(doc).tasks.pop()
      })
    })
    expect(button.textContent).toBe("")
    expect(button.disabled).toBe(true)
  })
})

describe("useStateSyncLogState over several documents", () => {
  it("follows every document it is given, each for what was read of it", async () => {
    const { doc, create } = await setup()
    const other = await StateSyncLogDoc.load<Board>({
      connection: (await create("work")).createConnection(),
    })
    let renders = 0
    function Names() {
      renders++
      const text = useStateSyncLogState(
        [doc, other],
        (board, another) => `${board.name} + ${another.name}`
      )
      return <p>{text}</p>
    }
    const { container } = await render(<Names />)
    expect(container.textContent).toBe("home + work")
    const before = renders

    await acting(() => {
      update(() => {
        draft(doc).tasks[0].title = "rye bread"
      })
      update(() => {
        draft(other).tasks[0].done = true
      })
    })
    expect(renders).toBe(before)

    await acting(() => {
      update(() => {
        draft(other).name = "office"
      })
    })
    expect(container.textContent).toBe("home + office")
    await acting(() => {
      update(() => {
        draft(doc).name = "house"
      })
    })
    expect(container.textContent).toBe("house + office")
  })
})

describe("useStateSyncLogState as its arguments change", () => {
  it("takes another number of documents, and deps then none, without React warning", async () => {
    const { doc, create } = await setup()
    const other = await StateSyncLogDoc.load<Board>({
      connection: (await create("work")).createConnection(),
    })
    function Names({ two, withDeps }: { two: boolean; withDeps: boolean }) {
      const text = useStateSyncLogState(
        two ? [doc, other] : [doc],
        (...boards: Board[]) => boards.map((board) => board.name).join(" + "),
        withDeps ? [two] : undefined
      )
      return <p>{text}</p>
    }
    await silencingErrors(async (errors) => {
      const { container, rerender } = await render(<Names two={false} withDeps />)
      expect(container.textContent).toBe("home")
      await rerender(<Names two withDeps />)
      expect(container.textContent).toBe("home + work")
      await rerender(<Names two withDeps={false} />)
      expect(container.textContent).toBe("home + work")
      await acting(() => {
        update(() => {
          draft(other).name = "office"
        })
      })
      expect(container.textContent).toBe("home + office")
      expect(errors).not.toHaveBeenCalled()
    })
  })
})

describe("useStateSyncLogStatus", () => {
  it("gives the status as it changes, and null for no source", async () => {
    const { storeDoc } = await setup()
    // the server answers an append when the test says
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    const connection = storeDoc.createConnection()
    const doc = await StateSyncLogDoc.load<Board>({
      connection: { ...connection, append: (args) => answered.then(() => connection.append(args)) },
    })
    function Pending() {
      const status = useStateSyncLogStatus(doc)
      const none = useStateSyncLogStatus(null)
      return (
        <p>
          {status.pendingTxs} {String(none)}
        </p>
      )
    }
    const { container } = await render(<Pending />)
    expect(container.textContent).toBe("0 null")
    await acting(() => {
      update(() => {
        draft(doc).name = "office"
      })
    })
    expect(container.textContent).toBe("1 null")
    await acting(answer)
    expect(container.textContent).toBe("0 null")
  })
})

describe("useStateSyncLogDoc", () => {
  it("loads the document, also in strict mode, and disposes of it when unmounted", async () => {
    const { storeDoc } = await setup()
    const docs = new Set<StateSyncLogDoc<Board>>()
    const connections: string[] = []
    function Page() {
      const { doc, error, loader } = useStateSyncLogDoc<Board>(
        () => ({ connection: storeDoc.createConnection() }),
        []
      )
      const status = useStateSyncLogStatus(loader)
      if (status) connections.push(status.connection)
      if (error) return <p>failed</p>
      if (!doc) return <p>loading</p>
      docs.add(doc)
      return <Name doc={doc} />
    }
    function Name({ doc }: { doc: StateSyncLogDoc<Board> }) {
      const name = useStateSyncLogState(doc, (board) => board.name)
      return (
        <button type="button" onClick={() => update(() => void (draft(doc).name = "office"))}>
          {name}
        </button>
      )
    }
    const { container, root } = await render(
      <StrictMode>
        <Page />
      </StrictMode>
    )
    await settle()
    expect(container.textContent).toBe("home")
    expect(connections.at(-1)).toBe("live")
    expect(docs.size).toBe(1)
    const [doc] = docs

    await acting(() => container.querySelector("button")?.click())
    expect(container.textContent).toBe("office")
    expect(doc.getStatus().stopped).toBeNull()

    await act(() => root.unmount())
    expect(() => update(() => void (draft(doc).name = "gone"))).toThrow()
  })

  it("loads another document when the deps change, and never shows the one of the others", async () => {
    const { storeDoc, create } = await setup()
    const sources = { home: storeDoc, work: await create("work") }
    const shown: string[] = []
    function Page({ which }: { which: keyof typeof sources }) {
      const { doc } = useStateSyncLogDoc<Board>(
        () => ({ connection: sources[which].createConnection() }),
        [which]
      )
      const text = doc ? doc.getState().name : "loading"
      shown.push(`${which}:${text}`)
      return <p>{text}</p>
    }
    const { container, rerender } = await render(<Page which="home" />)
    await settle()
    expect(container.textContent).toBe("home")

    await rerender(<Page which="work" />)
    await settle()
    expect(container.textContent).toBe("work")
    expect(shown).not.toContain("work:home")
  })

  it("gives the error of a load that fails", async () => {
    const { store } = await setup()
    let failure: unknown = null
    function Page() {
      const { doc, error } = useStateSyncLogDoc<Board>(
        () => ({ connection: store.doc("no such document").createConnection() }),
        []
      )
      failure = error
      return <p>{error ? "failed" : doc ? "loaded" : "loading"}</p>
    }
    const { container } = await render(<Page />)
    await settle()
    expect(container.textContent).toBe("failed")
    expect(isStateSyncLogError(failure, "notFound")).toBe(true)
  })
})

describe("useStateSyncLogState over the ephemeral state", () => {
  type User = { id: string; name: string; color: string }
  const usersOf = (doc: StateSyncLogDoc<Board>) => ephemeralState<User>(doc, "users")

  // as in docs/13-ephemeral-state.md
  function Avatars({ doc, me }: { doc: StateSyncLogDoc<Board>; me: User }) {
    useEffect(() => {
      const { setLocal } = usersOf(doc)
      setLocal(me)
      return () => setLocal(null)
    }, [doc, me])
    const users = useStateSyncLogState(usersOf(doc), ({ peers }) => [
      ...new Map(peers.map(({ value }) => [value.id, value])).values(),
    ])
    return users.map((user) => <span key={user.id}>{user.name}</span>)
  }

  it("shows the others, and keeps them across renders in a row", async () => {
    const { load } = await setup()
    const anaDoc = await load()
    const luisDoc = await load()
    const tabDoc = await load()
    const ana = { id: "ana", name: "Ana", color: "red" }
    const luis = { id: "luis", name: "Luis", color: "blue" }
    const { container, rerender } = await render(
      <StrictMode>
        <Avatars doc={anaDoc} me={ana} />
      </StrictMode>
    )
    await render(<Avatars doc={luisDoc} me={luis} />)
    // a second tab of Luis: one avatar per user
    await render(<Avatars doc={tabDoc} me={luis} />)
    await settle()
    expect(container.textContent).toBe("Luis")

    for (let i = 0; i < 5; i++) {
      await rerender(
        <StrictMode>
          <Avatars doc={anaDoc} me={{ ...ana }} />
        </StrictMode>
      )
    }
    expect(container.textContent).toBe("Luis")
    expect(
      usersOf(luisDoc)
        .getState()
        .peers.map(({ value }) => value.name)
    ).toEqual(["Ana", "Luis"])

    luisDoc.dispose()
    tabDoc.dispose()
    await settle()
    expect(container.textContent).toBe("")
  })
})
