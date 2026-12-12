// Shared between web (runs in the browser) and api.
// Only types, schemas and constants here: no secrets, no DB code, no Node-only modules.

import { z } from "zod";

// ---------- Auth ----------

/** bcrypt only uses the first 72 BYTES of a password; anything after is silently ignored. */
export const PASSWORD_MAX_BYTES = 72;
export const PASSWORD_MIN_LENGTH = 8;

/** UTF-8 byte length, computed by hand so this file needs neither browser nor Node APIs. */
function utf8Length(s: string): number {
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export const credentialsSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254, "Email is too long")
    .pipe(z.email("Enter a valid email address")),
  password: z
    .string()
    .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
    .refine((p) => utf8Length(p) <= PASSWORD_MAX_BYTES, {
      // Bytes, not characters: emoji and many non-Latin characters take 2–4 bytes each.
      message: "Password is too long",
    }),
});
export type Credentials = z.infer<typeof credentialsSchema>;

/** What the API returns about a user. Never includes the password hash. */
export interface PublicUser {
  id: string;
  email: string;
  createdAt: string;
}

// ---------- Documents ----------

/** Upload limit, shared so the browser can reject big files before uploading them. */
export const MAX_UPLOAD_MB = 50;
export const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

/** PDF only for now. */
export const ACCEPTED_UPLOAD = { extension: ".pdf", mimeType: "application/pdf" } as const;

/**
 * queued → processing → ready | failed.
 * replaced: an older version superseded by a newer ready one; kept as history, never searched.
 * Must match the document_status enum in apps/api/src/db/schema.ts.
 */
export const DOCUMENT_STATUSES = ["queued", "processing", "ready", "failed", "replaced"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export interface DocumentVersionSummary {
  id: string;
  versionNumber: number;
  filename: string;
  sizeBytes: number;
  status: DocumentStatus;
  error: string | null;
  pageCount: number | null;
  createdAt: string;
  processedAt: string | null;
}

export interface DocumentSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** The version answers come from. Null until a first version finishes processing. */
  currentVersion: DocumentVersionSummary | null;
  /** The newest upload, which may still be processing. */
  latestVersion: DocumentVersionSummary;
}

export interface DocumentDetail extends DocumentSummary {
  /** Every version, newest first. */
  versions: DocumentVersionSummary[];
}

// ---------- Conversations ----------

export const QUESTION_MAX_LENGTH = 2000;

export const askSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "Ask a question")
    .max(QUESTION_MAX_LENGTH, `Questions are limited to ${QUESTION_MAX_LENGTH} characters`),
  /** Only search these documents (still only the user's own). Omitted: all of them. */
  documentIds: z.array(z.uuid()).max(100).optional(),
});
export type AskInput = z.infer<typeof askSchema>;

export interface MessageCitation {
  /** The number used in the answer text, e.g. 1 for "[1]". */
  position: number;
  documentId: string;
  versionId: string;
  documentTitle: string;
  versionNumber: number;
  pageStart: number;
  pageEnd: number;
  quote: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** True when a cited document was deleted: the answer text has been removed. */
  redacted: boolean;
  citations: MessageCitation[];
  createdAt: string;
}

export interface ConversationSummary {
  id: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationDetail extends ConversationSummary {
  /** Oldest first. */
  messages: ChatMessage[];
}

// ---------- API errors ----------

export interface ApiError {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}
