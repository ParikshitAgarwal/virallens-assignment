import { warmUpEmbedder } from "../ingest/embed";
import { storage } from "../storage";
import { failVersionAfterRetries, ingestVersion } from "./ingest";
import { boss, QUEUES, startQueue, type IngestJob, type PurgeFilesJob } from "./queue";

/**
 * The worker runs inside the API process: one Node process, one copy of the embedding model,
 * shared by ingestion and (from step 6) question embedding.
 *
 * Jobs carry ids created by our own routes after their ownership checks, so the worker acts on
 * them without a session user.
 */
export async function startJobs(): Promise<void> {
  await startQueue();

  // Load the model in the background so the API can serve requests meanwhile.
  warmUpEmbedder().catch((err: unknown) => console.error("Embedding model failed to load:", err));

  // Two documents at a time: embedding is CPU-heavy and the model is shared.
  await boss.work<IngestJob>(QUEUES.ingest, { localConcurrency: 2 }, async ([job]) => {
    if (job) await ingestVersion(job.data.versionId);
  });

  await boss.work<IngestJob>(QUEUES.ingestFailed, async ([job]) => {
    if (job) await failVersionAfterRetries(job.data.versionId);
  });

  // Throws on failure, so pg-boss retries until storage confirms the files are gone.
  await boss.work<PurgeFilesJob>(QUEUES.purgeFiles, async ([job]) => {
    if (job) await storage.delete(job.data.keys);
  });
}

/** Stops taking new jobs and waits for running ones to finish (up to 30 s). */
export async function stopJobs(): Promise<void> {
  await boss.stop({ graceful: true, timeout: 30_000 });
}
