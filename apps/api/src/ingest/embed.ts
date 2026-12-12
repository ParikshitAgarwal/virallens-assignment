import { env, pipeline, type FeatureExtractionPipeline } from "@huggingface/transformers";
import { EMBEDDING_DIMENSIONS } from "../db/schema";

/**
 * Local embeddings with nomic-embed-text-v1.5 (open, Apache-2.0), run on our own CPU through
 * ONNX Runtime. Document text never leaves the server.
 *
 * The model is downloaded once from Hugging Face into ./.models (relative to the working
 * directory, like LOCAL_STORAGE_DIR) and loaded from there afterwards. In Docker it is baked
 * into the image so nothing is downloaded at runtime.
 */

const MODEL_ID = "nomic-ai/nomic-embed-text-v1.5";
env.cacheDir = "./.models";

// nomic is trained with these task prefixes; leaving them out noticeably hurts retrieval.
const DOCUMENT_PREFIX = "search_document: ";
const QUERY_PREFIX = "search_query: ";

const BATCH_SIZE = 16;

let loading: Promise<FeatureExtractionPipeline> | undefined;

function getExtractor(): Promise<FeatureExtractionPipeline> {
  loading ??= (
    pipeline("feature-extraction", MODEL_ID, { dtype: "q8" }) as Promise<FeatureExtractionPipeline>
  ).catch((err: unknown) => {
    loading = undefined; // allow a retry after a failed download or load
    throw err;
  });
  return loading;
}

/** Loads the model (downloading it on first use). Call at worker start to fail fast. */
export async function warmUpEmbedder(): Promise<void> {
  await getExtractor();
}

/**
 * A token counter using the model's own tokenizer, so chunk sizes are measured the way the model
 * reads them. Returned as a plain function because the chunker calls it many times.
 */
export async function loadTokenCounter(): Promise<(text: string) => number> {
  const { tokenizer } = await getExtractor();
  return (text) => tokenizer.encode(text, { add_special_tokens: false }).length;
}

export function embedDocuments(texts: string[]): Promise<number[][]> {
  return embed(texts.map((t) => DOCUMENT_PREFIX + t));
}

export async function embedQuery(text: string): Promise<number[]> {
  const [vector] = await embed([QUERY_PREFIX + text]);
  return vector!;
}

async function embed(texts: string[]): Promise<number[][]> {
  const extractor = await getExtractor();
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const output = await extractor(texts.slice(i, i + BATCH_SIZE), { pooling: "mean", normalize: true });
    vectors.push(...(output.tolist() as number[][]));
  }
  for (const v of vectors) {
    if (v.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Embedding has ${v.length} dimensions, expected ${EMBEDDING_DIMENSIONS}`);
    }
  }
  return vectors;
}
