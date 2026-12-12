import { config } from "./config";
import { pool } from "./db/client";
import { createApp } from "./app";
import { startJobs, stopJobs } from "./jobs/worker";

// Migrations are never run from here (ours or pg-boss's): the user applies them with
// `pnpm --filter api db:migrate`.

// The queue starts before the server listens, because uploads enqueue jobs.
await startJobs();

const server = createApp().listen(config.API_PORT, () => {
  console.log(`API listening on port ${config.API_PORT}`);
});

async function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close();
  await stopJobs();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
