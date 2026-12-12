import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { config } from "../config";
import * as schema from "./schema";

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
});

pool.on("error", (err) => {
  console.error("Idle Postgres client error", err.message);
});

export const db = drizzle({ client: pool, schema });
