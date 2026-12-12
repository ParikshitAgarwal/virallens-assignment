import { sql } from "drizzle-orm";
import { PgBoss, fromDrizzle } from "pg-boss";
import { config } from "../config";
import type { db } from "../db/client";

/**
 * Background jobs on pg-boss: the queue lives in our own Postgres (schema `pgboss`), so a job
 * can be created in the same transaction as the rows it is about. Either both commit or neither.
 *
 * pg-boss never creates or migrates its schema here (`migrate: false`): like our own tables, it
 * is installed by a migration the user applies.
 */

export const QUEUES = {
  ingest: "ingest-document",
  /** Jobs that used up their retries (or timed out on the last one) land here. */
  ingestFailed: "ingest-document-failed",
  purgeFiles: "purge-files",
} as const;

export interface IngestJob {
  versionId: string;
}

export interface PurgeFilesJob {
  keys: string[];
}

export const INGEST_RETRY_LIMIT = 3;

export const boss = new PgBoss({
  connectionString: config.DATABASE_URL,
  schema: "pgboss",
  migrate: false,
  createSchema: false,
  max: 4,
  application_name: "docs-chat-jobs",
});

boss.on("error", (err) => {
  console.error("Job queue error:", err.message);
});

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Starts pg-boss and makes sure our queues exist (createQueue is a no-op when they do). */
export async function startQueue(): Promise<void> {
  await boss.start();
  await boss.createQueue(QUEUES.ingestFailed);
  await boss.createQueue(QUEUES.ingest, {
    retryLimit: INGEST_RETRY_LIMIT,
    retryDelay: 30,
    retryBackoff: true,
    retryDelayMax: 600,
    expireInSeconds: 15 * 60,
    deadLetter: QUEUES.ingestFailed,
  });
  await boss.createQueue(QUEUES.purgeFiles, {
    retryLimit: 10,
    retryDelay: 60,
    retryBackoff: true,
    retryDelayMax: 3600,
  });
}

/** Queues processing of a new version, inside the caller's transaction. */
export async function enqueueIngest(tx: Tx, job: IngestJob): Promise<void> {
  await boss.send(QUEUES.ingest, job, { db: fromDrizzle(tx, sql), singletonKey: job.versionId });
}

/** Queues deletion of stored files, inside the transaction that deletes their rows. */
export async function enqueuePurgeFiles(tx: Tx, job: PurgeFilesJob): Promise<void> {
  if (job.keys.length === 0) return;
  await boss.send(QUEUES.purgeFiles, job, { db: fromDrizzle(tx, sql) });
}
