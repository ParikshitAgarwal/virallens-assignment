import { defineConfig } from "drizzle-kit";

// Load the repo-root .env if present (Node's built-in loader; no dotenv package needed).
// `db:generate` doesn't need a database; only `db:migrate` uses DATABASE_URL.
try {
  process.loadEnvFile("../../.env");
} catch {
  // No .env file: rely on the environment.
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./migrations",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "",
  },
  strict: true,
  verbose: true,
});
