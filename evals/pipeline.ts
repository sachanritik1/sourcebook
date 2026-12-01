import {
  citedAnswer,
  INSUFFICIENT_EVIDENCE,
  InvalidCitationError,
  type AnswerProvider,
} from "../src/ai/answers";
import {
  INDEX_BATCH_SIZE,
  vectorLiteral,
  type EmbeddingProvider,
} from "../src/ai/embeddings";
import type { RetrievedChunk } from "../src/ai/retrieval";
import { chunkText } from "../src/processing/chunks";
import type { CorpusDocument } from "./dataset";

/**
 * An in-memory copy of the production question path. It reuses the real
 * chunker, embedding provider, answer provider, and citation validator, and
 * replaces only the PostgreSQL parts (pgvector search, tenancy, usage rows),
 * which the integration tests already cover.
 */

type IndexedChunk = { chunk: Omit<RetrievedChunk, "score">; vector: number[] };
export type EvalIndex = { chunks: IndexedChunk[]; inputTokens: number };

export async function buildIndex(
  corpus: CorpusDocument[],
  embeddings: EmbeddingProvider,
): Promise<EvalIndex> {
  const pending = corpus.flatMap((doc) =>
    chunkText(doc.text).map((content, ordinal) => ({
      chunkId: `${doc.id}#${String(ordinal).padStart(3, "0")}`,
      documentId: doc.id,
      filename: doc.filename,
      ordinal,
      content,
    })),
  );
  const chunks: IndexedChunk[] = [];
  let inputTokens = 0;
  for (let i = 0; i < pending.length; i += INDEX_BATCH_SIZE) {
    const batch = pending.slice(i, i + INDEX_BATCH_SIZE);
    const result = await embeddings.embed(batch.map((c) => c.content));
    if (result.vectors.length !== batch.length)
      throw new Error(
        "Embedding provider returned the wrong number of vectors",
      );
    result.vectors.forEach((vector, j) => {
      vectorLiteral(vector); // same validation the worker applies
      chunks.push({ chunk: batch[j]!, vector });
    });
    inputTokens += result.inputTokens;
  }
  return { chunks, inputTokens };
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Mirrors `ORDER BY embedding <=> query, chunk id LIMIT topK` in retrieval.ts. */
export function search(
  index: EvalIndex,
  vector: number[],
  topK: number,
): RetrievedChunk[] {
  return index.chunks
    .map(({ chunk, vector: chunkVector }) => ({
      ...chunk,
      score: cosineSimilarity(vector, chunkVector),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0),
    )
    .slice(0, topK);
}

export type PipelineOutput = {
  retrieved: RetrievedChunk[];
  answer: string;
  citations: { filename: string; ordinal: number; excerpt: string }[];
  abstained: boolean;
  /** Set when the provider output failed validation (the API would return 502). */
  error?: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
};

export async function askQuestion(
  question: string,
  index: EvalIndex,
  embeddings: EmbeddingProvider,
  answers: AnswerProvider,
  topK: number,
): Promise<PipelineOutput> {
  const started = Date.now();
  const query = await embeddings.embed([question]);
  const retrieved = search(index, query.vectors[0]!, topK);
  const base = {
    retrieved,
    inputTokens: query.inputTokens,
    outputTokens: 0,
  };
  if (retrieved.length === 0)
    return {
      ...base,
      answer: INSUFFICIENT_EVIDENCE,
      citations: [],
      abstained: true,
      latencyMs: Date.now() - started,
    };

  const draft = await answers.answer(question, retrieved);
  const usage = {
    inputTokens: base.inputTokens + draft.inputTokens,
    outputTokens: draft.outputTokens,
  };
  try {
    const grounded = citedAnswer(draft, retrieved);
    return {
      ...base,
      ...usage,
      answer: grounded.answer,
      citations: grounded.citations,
      abstained: grounded.citations.length === 0,
      latencyMs: Date.now() - started,
    };
  } catch (error) {
    if (!(error instanceof InvalidCitationError)) throw error;
    return {
      ...base,
      ...usage,
      answer: draft.answer,
      citations: [],
      abstained: false,
      error: "invalid_citation",
      latencyMs: Date.now() - started,
    };
  }
}
