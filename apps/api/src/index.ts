import { config } from "./config";
import { pool } from "./db/client";
import { createApp } from "./app";

// Starts the HTTP server only. Migrations are never run from here: the user applies them
// with `pnpm --filter api db:migrate`.
const server = createApp().listen(config.API_PORT, () => {
  console.log(`API listening on port ${config.API_PORT}`);
});

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
