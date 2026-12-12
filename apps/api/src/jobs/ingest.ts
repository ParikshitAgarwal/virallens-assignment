import { buffer } from "node:stream/consumers";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { chunks, documents, documentVersions } from "../db/schema";
import { chunkBlocks } from "../ingest/chunk";
import { embedDocuments, loadTokenCounter } from "../ingest/embed";
import { parsePdf, PdfParseError } from "../ingest/parse-pdf";
import { storage } from "../storage";
import { StorageNotFoundError } from "../storage/types";

/**
 * Processes one uploaded version: read → parse → chunk → embed → save → switch versions.
 *
 * Errors:
 * - A problem with the file itself (PdfParseError, missing file) marks the version "failed"
 *   at once with a message for the user; retrying would not help.
 * - Anything else is thrown, so pg-boss retries with backoff. After the last retry the job
 *   goes to the dead-letter queue, whose handler marks the version "failed".
 * While a version fails or retries, the previous current version keeps answering.
 */
export async function ingestVersion(versionId: string): Promise<void> {
  const [version] = await db
    .select({
      status: documentVersions.status,
      versionNumber: documentVersions.versionNumber,
      storageKey: documentVersions.storageKey,
      documentId: documentVersions.documentId,
      title: documents.title,
    })
    .from(documentVersions)
    .innerJoin(documents, eq(documents.id, documentVersions.documentId))
    .where(eq(documentVersions.id, versionId))
    .limit(1);

  // Deleted since it was queued, or already handled by an earlier attempt.
  if (!version || version.status === "ready" || version.status === "replaced") return;

  // A newer version is already current: this one would never be used, so skip the work.
  if (await newerVersionIsCurrent(version.documentId, version.versionNumber)) {
    await markReplaced(versionId);
    return;
  }

  await db
    .update(documentVersions)
    .set({ status: "processing", error: null })
    .where(eq(documentVersions.id, versionId));

  let parsed;
  try {
    const bytes = await buffer(await storage.getStream(version.storageKey));
    parsed = await parsePdf(bytes);
  } catch (err) {
    if (err instanceof PdfParseError) return markFailed(versionId, err.message);
    if (err instanceof StorageNotFoundError) {
      return markFailed(versionId, "The uploaded file is missing. Please upload it again.");
    }
    throw err;
  }

  const countTokens = await loadTokenCounter();
  const pieces = chunkBlocks(parsed.blocks, version.title, countTokens);
  if (pieces.length === 0) return markFailed(versionId, "No text could be extracted from this PDF.");
  const vectors = await embedDocuments(pieces.map((p) => p.embedText));

  await db.transaction(async (tx) => {
    // Same lock as uploads and deletes take, so version switches never interleave.
    const [doc] = await tx
      .select({ currentVersionId: documents.currentVersionId })
      .from(documents)
      .where(eq(documents.id, version.documentId))
      .for("update");
    if (!doc) return; // the document was deleted while we worked

    // Re-check under the lock: a newer version may have become current meanwhile.
    let previousId: string | null = null;
    if (doc.currentVersionId) {
      const [current] = await tx
        .select({ versionNumber: documentVersions.versionNumber })
        .from(documentVersions)
        .where(eq(documentVersions.id, doc.currentVersionId));
      if (current && current.versionNumber > version.versionNumber) {
        await tx
          .update(documentVersions)
          .set({ status: "replaced", processedAt: new Date(), pageCount: parsed.pageCount })
          .where(eq(documentVersions.id, versionId));
        return;
      }
      previousId = doc.currentVersionId;
    }

    await tx.delete(chunks).where(eq(chunks.versionId, versionId));
    for (let i = 0; i < pieces.length; i += 200) {
      await tx.insert(chunks).values(
        pieces.slice(i, i + 200).map((p, j) => ({
          versionId,
          chunkIndex: p.chunkIndex,
          kind: p.kind,
          heading: p.heading,
          content: p.content,
          pageStart: p.pageStart,
          pageEnd: p.pageEnd,
          tokenCount: p.tokenCount,
          embedding: vectors[i + j]!,
        })),
      );
    }

    await tx
      .update(documentVersions)
      .set({ status: "ready", error: null, pageCount: parsed.pageCount, processedAt: new Date() })
      .where(eq(documentVersions.id, versionId));

    if (previousId && previousId !== versionId) {
      // The old version stays as history (row and file) but can never be searched again.
      await tx.delete(chunks).where(eq(chunks.versionId, previousId));
      await tx
        .update(documentVersions)
        .set({ status: "replaced" })
        .where(eq(documentVersions.id, previousId));
    }

    await tx
      .update(documents)
      .set({ currentVersionId: versionId, updatedAt: new Date() })
      .where(eq(documents.id, version.documentId));
  });

  if (parsed.pagesWithoutText.length > 0) {
    console.warn(
      `Version ${versionId}: no text on page(s) ${parsed.pagesWithoutText.join(", ")}; their content is not searchable`,
    );
  }
}

/** Dead-letter handler: the job used up its retries or timed out. */
export async function failVersionAfterRetries(versionId: string): Promise<void> {
  await db
    .update(documentVersions)
    .set({
      status: "failed",
      error: "Processing failed after several attempts. Please try uploading again.",
      processedAt: new Date(),
    })
    .where(
      and(eq(documentVersions.id, versionId), inArray(documentVersions.status, ["queued", "processing"])),
    );
}

async function newerVersionIsCurrent(documentId: string, versionNumber: number): Promise<boolean> {
  const [current] = await db
    .select({ versionNumber: documentVersions.versionNumber })
    .from(documents)
    .innerJoin(documentVersions, eq(documentVersions.id, documents.currentVersionId))
    .where(eq(documents.id, documentId));
  return current !== undefined && current.versionNumber > versionNumber;
}

async function markReplaced(versionId: string): Promise<void> {
  await db
    .update(documentVersions)
    .set({ status: "replaced", processedAt: new Date() })
    .where(eq(documentVersions.id, versionId));
}

async function markFailed(versionId: string, message: string): Promise<void> {
  await db
    .update(documentVersions)
    .set({ status: "failed", error: message, processedAt: new Date() })
    .where(eq(documentVersions.id, versionId));
}
