import { sql, type SQL } from "drizzle-orm";
import { db } from "../db/client";
import { embedQuery } from "../ingest/embed";

/**
 * Finds the chunks that can answer a question, from ONE user's documents and only their CURRENT
 * versions. Both rules live in the same join, used by both searches:
 *
 *   chunks c JOIN documents d ON d.current_version_id = c.version_id AND d.user_id = <session user>
 *
 * Two searches run, then merge:
 *   - meaning:  nearest embeddings (pgvector HNSW, cosine)
 *   - words:    Postgres full-text search, any of the question's words
 * Merged with Reciprocal Rank Fusion: a chunk ranked high by either search ends up high.
 *
 * Then an evidence gate: if nothing is close enough, the answer is "not found" and no LLM is
 * called. A wrong answer is worse than no answer.
 */

const CANDIDATES_PER_SEARCH = 20;
const RRF_K = 60;

/** Sources sent to the LLM are capped by tokens (Groq free tier: 8K tokens per minute). */
export const SOURCE_TOKEN_BUDGET = 3000;
export const MAX_SOURCES = 6;

/**
 * Evidence thresholds (cosine similarity, 0–1). nomic gives even unrelated text ~0.5, so these
 * are starting values, to be tuned with the eval set.
 */
export const STRONG_SIMILARITY = 0.6;
/** Below this a chunk is noise, even when it shares a word with the question. */
export const MIN_SIMILARITY = 0.5;

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  versionId: string;
  title: string;
  heading: string | null;
  kind: "text" | "table";
  content: string;
  pageStart: number;
  pageEnd: number;
  tokenCount: number;
  /** Cosine similarity to the question, when the meaning search found it. */
  similarity: number | null;
  /** Whether the keyword search found it. */
  keywordMatch: boolean;
  score: number;
}

export interface Retrieval {
  /** Ordered best first, within the token budget. Empty when the evidence is too weak. */
  sources: RetrievedChunk[];
  bestSimilarity: number | null;
  enoughEvidence: boolean;
}

interface Options {
  /** Limit the search to these documents (still only the user's own). */
  documentIds?: string[];
}

export async function retrieve(userId: string, question: string, options: Options = {}): Promise<Retrieval> {
  const vector = `[${(await embedQuery(question)).join(",")}]`;
  const anyOfWords = (question.match(/[\p{L}\p{N}]+/gu) ?? []).join(" or ");

  const ownCurrentChunks = sql`
    chunks c
    JOIN documents d ON d.current_version_id = c.version_id AND d.user_id = ${userId}`;
  const documentFilter: SQL = options.documentIds?.length
    ? sql`AND d.id IN (${sql.join(
        options.documentIds.map((id) => sql`${id}`),
        sql`, `,
      )})`
    : sql``;
  const columns = sql`
    c.id AS "chunkId", d.id AS "documentId", c.version_id AS "versionId", d.title, c.heading,
    c.kind, c.content, c.page_start AS "pageStart", c.page_end AS "pageEnd",
    c.token_count AS "tokenCount"`;

  type Row = Omit<RetrievedChunk, "similarity" | "keywordMatch" | "score">;

  const { byMeaning, byWords } = await db.transaction(async (tx) => {
    // HNSW picks its nearest candidates among ALL users' chunks before our WHERE filters them.
    // Iterative scans keep searching until enough of THIS user's chunks are found.
    await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
    await tx.execute(sql`SET LOCAL hnsw.ef_search = 100`);

    const meaning = await tx.execute<Row & { similarity: number }>(sql`
      SELECT ${columns}, 1 - (c.embedding <=> ${vector}::vector) AS similarity
      FROM ${ownCurrentChunks}
      WHERE true ${documentFilter}
      ORDER BY c.embedding <=> ${vector}::vector
      LIMIT ${CANDIDATES_PER_SEARCH}`);

    // Any of the question's words (OR), stemmed like the stored column. websearch_to_tsquery
    // never raises a syntax error, whatever the user typed; stop words are dropped.
    const words = await tx.execute<Row>(sql`
      WITH q AS (SELECT websearch_to_tsquery('english', ${anyOfWords}) AS query)
      SELECT ${columns}
      FROM ${ownCurrentChunks}, q
      WHERE c.content_tsv @@ q.query ${documentFilter}
      ORDER BY ts_rank_cd(c.content_tsv, q.query) DESC
      LIMIT ${CANDIDATES_PER_SEARCH}`);

    return { byMeaning: meaning.rows, byWords: words.rows };
  });

  // relaxed_order can return near-ties slightly out of order: sort again.
  byMeaning.sort((a, b) => b.similarity - a.similarity);

  const merged = new Map<string, RetrievedChunk>();
  byMeaning.forEach((row, rank) => {
    merged.set(row.chunkId, {
      ...row,
      similarity: Number(row.similarity),
      keywordMatch: false,
      score: 1 / (RRF_K + rank + 1),
    });
  });
  byWords.forEach((row, rank) => {
    const existing = merged.get(row.chunkId);
    if (existing) {
      existing.keywordMatch = true;
      existing.score += 1 / (RRF_K + rank + 1);
    } else {
      merged.set(row.chunkId, {
        ...row,
        similarity: null,
        keywordMatch: true,
        score: 1 / (RRF_K + rank + 1),
      });
    }
  });

  const bestSimilarity = byMeaning[0] ? Number(byMeaning[0].similarity) : null;
  const anyKeywordMatch = byWords.length > 0;
  const enoughEvidence =
    bestSimilarity !== null &&
    (bestSimilarity >= STRONG_SIMILARITY || (anyKeywordMatch && bestSimilarity >= MIN_SIMILARITY));

  if (!enoughEvidence) return { sources: [], bestSimilarity, enoughEvidence };

  // Best first; drop noise; fill the token budget (skipping a chunk that doesn't fit, so a big
  // table doesn't crowd out everything after it).
  const ranked = [...merged.values()]
    .filter((c) => c.similarity === null || c.similarity >= MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score);
  const sources: RetrievedChunk[] = [];
  let tokens = 0;
  for (const chunk of ranked) {
    if (sources.length >= MAX_SOURCES) break;
    if (tokens + chunk.tokenCount > SOURCE_TOKEN_BUDGET) continue;
    sources.push(chunk);
    tokens += chunk.tokenCount;
  }

  return { sources, bestSimilarity, enoughEvidence: sources.length > 0 };
}
