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
