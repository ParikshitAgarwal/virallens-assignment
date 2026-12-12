import { sql } from "drizzle-orm";
import {
  bigint,
  customType,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  vector,
  type AnyPgColumn,
  type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core";

// Case-insensitive text (Postgres `citext` extension), so "A@x.com" and "a@x.com" are one account.
const citext = customType<{ data: string }>({
  dataType: () => "citext",
});

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

// Ownership lives in exactly two places: documents.user_id and conversations.user_id.
// Every other table reaches its owner through them (version → document, message → conversation),
// so there is one source of truth that can't disagree. Every query must reach one of these roots
// and filter by the session user's id, never an id taken from the request.

// ---------- Users ----------

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: citext("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  createdAt: createdAt(),
});

// ---------- Documents and versions ----------

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    currentVersionId: uuid("current_version_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t): PgTableExtraConfigValue[] => [
    index("documents_user_id_idx").on(t.userId),
    foreignKey({
      name: "documents_current_version_fk",
      columns: [t.id, t.currentVersionId],
      foreignColumns: [documentVersions.documentId, documentVersions.id],
    }),
  ],
);

/**
 * queued → processing → ready | failed.
 * replaced: an older version replaced by a newer ready one. Its row and file are kept as
 * history (listable, downloadable) but its chunks are deleted, so it can never be searched.
 */
export const documentStatus = pgEnum("document_status", [
  "queued",
  "processing",
  "ready",
  "failed",
  "replaced",
]);

/** One upload of a document. */
export const documentVersions = pgTable(
  "document_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    documentId: uuid("document_id")
      .notNull()
      .references((): AnyPgColumn => documents.id, { onDelete: "cascade" }),
    versionNumber: integer("version_number").notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull().unique(),
    status: documentStatus("status").notNull().default("queued"),
    error: text("error"),
    pageCount: integer("page_count"),
    createdAt: createdAt(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (t) => [
    unique("document_versions_document_version_uq").on(t.documentId, t.versionNumber),
    unique("document_versions_document_id_id_uq").on(t.documentId, t.id),
  ],
);

// ---------- Chunks ----------

/** nomic-embed-text-v1.5 returns 768 numbers per text. Changing the model means a new migration. */
export const EMBEDDING_DIMENSIONS = 768;

// Postgres full-text search vector, for the keyword half of hybrid search.
const tsvector = customType<{ data: string }>({
  dataType: () => "tsvector",
});

export const chunkKind = pgEnum("chunk_kind", ["text", "table"]);

/**
 * A searchable piece of one document version. No user_id: ownership is reached through
 * version → document. Retrieval joins on documents.current_version_id, so only current
 * versions are ever searched; a replaced version's chunks are deleted anyway.
 */
export const chunks = pgTable(
  "chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    versionId: uuid("version_id")
      .notNull()
      .references(() => documentVersions.id, { onDelete: "cascade" }),
    /** Order within the version, from 0. */
    chunkIndex: integer("chunk_index").notNull(),
    kind: chunkKind("kind").notNull(),
    /** The nearest heading above the chunk, if any. */
    heading: text("heading"),
    /** The text shown as the citation (tables as markdown). */
    content: text("content").notNull(),
    /** 1-based, inclusive. */
    pageStart: integer("page_start").notNull(),
    pageEnd: integer("page_end").notNull(),
    tokenCount: integer("token_count").notNull(),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    /** Filled in by Postgres from heading + content; never written by the app. */
    contentTsv: tsvector("content_tsv")
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('english'::regconfig, coalesce(heading, '') || ' ' || content)`),
    createdAt: createdAt(),
  },
  (t) => [
    unique("chunks_version_id_chunk_index_uq").on(t.versionId, t.chunkIndex),
    index("chunks_embedding_hnsw_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
    index("chunks_content_tsv_gin_idx").using("gin", t.contentTsv),
  ],
);

// ---------- Conversations ----------

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("conversations_user_id_updated_at_idx").on(t.userId, t.updatedAt)],
);

export const messageRole = pgEnum("message_role", ["user", "assistant"]);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: messageRole("role").notNull(),
    content: text("content").notNull(),
    /**
     * Set when a document this answer cited is deleted: `content` is replaced with a notice,
     * because the answer text itself is content taken from that document.
     */
    redactedAt: timestamp("redacted_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("messages_conversation_id_created_at_idx").on(t.conversationId, t.createdAt)],
);

/**
 * One citation in an assistant answer. It stores its own page range and exact quote, because the
 * chunk it came from is deleted when a newer version replaces it; the answer stays readable as
 * history. Ownership is reached through message → conversation.
 *
 * Deleting the document deletes its citations (the quote is document content), and the delete
 * route redacts the answers that cited it in the same transaction.
 */
export const messageCitations = pgTable(
  "message_citations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    /** The number shown in the answer, e.g. 1 for "[1]". */
    position: integer("position").notNull(),
    documentId: uuid("document_id").notNull(),
    versionId: uuid("version_id").notNull(),
    /** 1-based, inclusive. */
    pageStart: integer("page_start").notNull(),
    pageEnd: integer("page_end").notNull(),
    /** Exact text from the source, checked by the server before the answer was saved. */
    quote: text("quote").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("message_citations_message_id_position_uq").on(t.messageId, t.position),
    index("message_citations_document_id_idx").on(t.documentId),
    // The version must belong to the document; deleting the document removes the citation.
    foreignKey({
      name: "message_citations_version_fk",
      columns: [t.documentId, t.versionId],
      foreignColumns: [documentVersions.documentId, documentVersions.id],
    }).onDelete("cascade"),
  ],
);
