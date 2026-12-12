import { createHash, randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { and, desc, eq, inArray, max } from "drizzle-orm";
import {
  ACCEPTED_UPLOAD,
  MAX_UPLOAD_BYTES,
  type DocumentDetail,
  type DocumentSummary,
  type DocumentVersionSummary,
} from "@app/shared";
import { db } from "../db/client";
import { documents, documentVersions, messageCitations, messages } from "../db/schema";
import { HttpError } from "../errors";
import { currentUserId } from "../auth/middleware";
import { storage, StorageNotFoundError, versionStorageKey } from "../storage";
import { isPdf, sanitizeFilename, titleFromFilename } from "../files";
import { enqueueIngest, enqueuePurgeFiles } from "../jobs/queue";

// Every query here reaches `documents` and filters by the signed-in user's id.
// Someone else's document is reported as 404 (not 403), so ids can't be probed.

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5, fieldSize: 1024 },
});

const idParam = z.uuid();
const uploadBody = z.object({
  /** Present when uploading a new version of an existing document. */
  documentId: z.uuid().optional(),
});

const REDACTED_TEXT = "This answer was removed because a document it quoted was deleted.";

const notFound = (what: string) => new HttpError(404, "not_found", `${what} not found`);

type VersionRow = typeof documentVersions.$inferSelect;
type DocumentRow = typeof documents.$inferSelect;

function toVersionSummary(v: VersionRow): DocumentVersionSummary {
  return {
    id: v.id,
    versionNumber: v.versionNumber,
    filename: v.filename,
    sizeBytes: v.sizeBytes,
    status: v.status,
    error: v.error,
    pageCount: v.pageCount,
    createdAt: v.createdAt.toISOString(),
    processedAt: v.processedAt?.toISOString() ?? null,
  };
}

/** versions must be this document's, newest first. */
function toDocumentDetail(doc: DocumentRow, versions: VersionRow[]): DocumentDetail {
  const summaries = versions.map(toVersionSummary);
  const latest = summaries[0];
  if (!latest) throw new Error(`Document ${doc.id} has no versions`);
  return {
    id: doc.id,
    title: doc.title,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    currentVersion: summaries.find((v) => v.id === doc.currentVersionId) ?? null,
    latestVersion: latest,
    versions: summaries,
  };
}

async function loadDocuments(userId: string, documentId?: string): Promise<DocumentDetail[]> {
  const docs = await db
    .select()
    .from(documents)
    .where(
      documentId
        ? and(eq(documents.userId, userId), eq(documents.id, documentId))
        : eq(documents.userId, userId),
    )
    .orderBy(desc(documents.updatedAt));
  if (docs.length === 0) return [];

  const versions = await db
    .select()
    .from(documentVersions)
    .where(
      inArray(
        documentVersions.documentId,
        docs.map((d) => d.id),
      ),
    )
    .orderBy(desc(documentVersions.versionNumber));

  return docs.map((doc) =>
    toDocumentDetail(
      doc,
      versions.filter((v) => v.documentId === doc.id),
    ),
  );
}

export const documentsRouter = Router();

documentsRouter.get("/", async (req, res) => {
  const details = await loadDocuments(currentUserId(req));
  const list: DocumentSummary[] = details.map(({ versions: _versions, ...summary }) => summary);
  res.json({ documents: list });
});

documentsRouter.get("/:id", async (req, res) => {
  const id = idParam.safeParse(req.params.id);
  if (!id.success) throw notFound("Document");
  const [doc] = await loadDocuments(currentUserId(req), id.data);
  if (!doc) throw notFound("Document");
  res.json({ document: doc });
});

documentsRouter.post("/", upload.single("file"), async (req, res) => {
  const userId = currentUserId(req);
  const { documentId } = uploadBody.parse(req.body ?? {});
  const file = req.file;
  if (!file) throw new HttpError(400, "no_file", "Attach a PDF in the `file` field");
  if (file.size === 0) throw new HttpError(400, "empty_file", "The file is empty");

  // Multer decodes the multipart filename as latin1; browsers send UTF-8.
  const filename = sanitizeFilename(Buffer.from(file.originalname, "latin1").toString("utf8"));
  if (!isPdf(filename, file.buffer)) {
    throw new HttpError(415, "unsupported_file", "Only PDF files are supported");
  }
  const sha256 = createHash("sha256").update(file.buffer).digest("hex");

  if (documentId) {
    const [latest] = await db
      .select({ sha256: documentVersions.sha256 })
      .from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(and(eq(documents.id, documentId), eq(documents.userId, userId)))
      .orderBy(desc(documentVersions.versionNumber))
      .limit(1);
    if (!latest) throw notFound("Document");
    if (latest.sha256 === sha256) {
      throw new HttpError(409, "duplicate_version", "This file is identical to the latest version");
    }
  }

  const docId = documentId ?? randomUUID();
  const versionId = randomUUID();
  const storageKey = versionStorageKey(userId, docId, versionId);

  // Save the bytes first; the rows are only committed once the file exists.
  await storage.put(storageKey, file.buffer, ACCEPTED_UPLOAD.mimeType);

  try {
    await db.transaction(async (tx) => {
      let versionNumber = 1;
      if (documentId) {
        // Row lock: two new versions of the same document uploaded at once get distinct numbers.
        const [locked] = await tx
          .select({ id: documents.id })
          .from(documents)
          .where(and(eq(documents.id, documentId), eq(documents.userId, userId)))
          .for("update");
        if (!locked) throw notFound("Document");
        const [row] = await tx
          .select({ highest: max(documentVersions.versionNumber) })
          .from(documentVersions)
          .where(eq(documentVersions.documentId, documentId));
        versionNumber = (row?.highest ?? 0) + 1;
        await tx.update(documents).set({ updatedAt: new Date() }).where(eq(documents.id, documentId));
      } else {
        await tx.insert(documents).values({ id: docId, userId, title: titleFromFilename(filename) });
      }

      await tx.insert(documentVersions).values({
        id: versionId,
        documentId: docId,
        versionNumber,
        filename,
        mimeType: ACCEPTED_UPLOAD.mimeType,
        sizeBytes: file.size,
        sha256,
        storageKey,
      });
      // Same transaction: the version and its processing job exist together or not at all.
      await enqueueIngest(tx, { versionId });
    });
  } catch (err) {
    // No rows were committed, so the saved file would be an orphan: remove it.
    await storage.delete([storageKey]).catch((cleanupErr) => {
      console.error(`Failed to remove orphaned upload ${storageKey}`, cleanupErr);
    });
    throw err;
  }

  const [doc] = await loadDocuments(userId, docId);
  res.status(201).json({ document: doc });
});

documentsRouter.get("/:id/versions/:versionId/file", async (req, res) => {
  const id = idParam.safeParse(req.params.id);
  const versionId = idParam.safeParse(req.params.versionId);
  if (!id.success || !versionId.success) throw notFound("File");

  const [version] = await db
    .select({ storageKey: documentVersions.storageKey, filename: documentVersions.filename })
    .from(documentVersions)
    .innerJoin(documents, eq(documents.id, documentVersions.documentId))
    .where(
      and(
        eq(documentVersions.id, versionId.data),
        eq(documents.id, id.data),
        eq(documents.userId, currentUserId(req)),
      ),
    )
    .limit(1);
  if (!version) throw notFound("File");

  let stream;
  try {
    stream = await storage.getStream(version.storageKey);
  } catch (err) {
    if (err instanceof StorageNotFoundError) throw notFound("File");
    throw err;
  }

  res.setHeader("Content-Type", ACCEPTED_UPLOAD.mimeType);
  res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(version.filename)}`);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  await pipeline(stream, res);
});

documentsRouter.delete("/:id", async (req, res) => {
  const userId = currentUserId(req);
  const id = idParam.safeParse(req.params.id);
  if (!id.success) throw notFound("Document");

  const keys = await db.transaction(async (tx) => {
    // Lock first: an answer being saved right now holds a share lock on this row, so we wait
    // for it and then see (and redact) it below. Answers saved after this see it deleted.
    const [locked] = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.id, id.data), eq(documents.userId, userId)))
      .for("update");
    if (!locked) throw notFound("Document");

    // Answers that cited this document, found before the delete cascades their citations away.
    const cited = await tx
      .selectDistinct({ messageId: messageCitations.messageId })
      .from(messageCitations)
      .innerJoin(documents, eq(documents.id, messageCitations.documentId))
      .where(and(eq(documents.id, id.data), eq(documents.userId, userId)));

    const versions = await tx
      .select({ storageKey: documentVersions.storageKey })
      .from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(and(eq(documents.id, id.data), eq(documents.userId, userId)));

    // Cascades to every version and their chunks in this transaction,
    // so the document stops being searchable the moment this commits.
    const deleted = await tx
      .delete(documents)
      .where(and(eq(documents.id, id.data), eq(documents.userId, userId)))
      .returning({ id: documents.id });
    if (deleted.length === 0) throw notFound("Document");

    // Delete means gone: an answer quoting this document is document content too. Its text is
    // replaced and its remaining citations (to other documents) removed; the question stays.
    const messageIds = cited.map((c) => c.messageId);
    if (messageIds.length > 0) {
      await tx
        .update(messages)
        .set({ content: REDACTED_TEXT, redactedAt: new Date() })
        .where(inArray(messages.id, messageIds));
      await tx.delete(messageCitations).where(inArray(messageCitations.messageId, messageIds));
    }

    const keys = versions.map((v) => v.storageKey);
    // Files go after the rows: a job queued in this transaction, retried until they are gone.
    await enqueuePurgeFiles(tx, { keys });
    return keys;
  });

  res.json({ deleted: { documentId: id.data, versions: keys.length } });
});
