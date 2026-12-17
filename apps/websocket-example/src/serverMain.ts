import { startServer } from "./server"

const { port } = await startServer(Number(process.env.PORT ?? 8080))
console.log(`listening on http://localhost:${port}`)
