# websocket-example

A shared todo list over WebSocket, end to end. Who creates a list may write to it; any other
user with a session may only read it.

| File | Runs in | What it does |
| --- | --- | --- |
| [src/server.ts](src/server.ts) | Node | The store, users and permissions, create/export/delete over HTTP, calls and pushes over one WebSocket per client (`/sync`), with access decided per document |
| [src/todoState.ts](src/todoState.ts) | Both | The types and rules of the document, and archiving the done todos in one tx (`update` with `keyedList`) |
| [src/todoList.ts](src/todoList.ts) | Both | Connects (`connectToServer`: one socket that reconnects, for all the lists), opens a document and edits it, and shows the cursors of the users (`ephemeralState`, over the same socket); knows nothing about the DOM |
| [src/browser.ts](src/browser.ts) | Browser | The page: IndexedDB persistence, read-only users (told by the server), the others' cursors, commit when the tab is hidden |
| [src/bot.ts](src/bot.ts) | Node | A client with no interface: comes in, archives the done todos, commits and leaves |
| [test/e2e.test.ts](test/e2e.test.ts) | Node | Real server and sockets: two users, two lists over one socket, a dropped socket, a stranger, a deletion, cursors |

```bash
pnpm server            # http://localhost:8080
pnpm dev               # the page; open it twice, or add ?user=bob for a reader
pnpm bot <docId>       # the docId is the hash of the page URL
pnpm test
```

The library is used from its sources (see `vite.config.ts` and `tsconfig.json`), so nothing has
to be built first.
