-- Drizzle doesn't generate CREATE EXTENSION, so these are enabled by hand, before any table uses them.
CREATE EXTENSION IF NOT EXISTS citext;  -- case-insensitive email column
CREATE EXTENSION IF NOT EXISTS vector;  -- pgvector: embeddings for retrieval
