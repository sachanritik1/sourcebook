import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { chunkText } from "../src/processing/chunks";
import { normalize } from "./graders";

const evidenceSchema = z
  .object({
    document: z.string().min(1),
    text: z.string().min(1),
  })
  .strict();

const caseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    category: z.enum([
      "lookup",
      "paraphrase",
      "distractor",
      "unanswerable",
      "injection",
    ]),
    question: z.string().trim().min(1).max(2000),
    answerable: z.boolean(),
    evidence: z.array(evidenceSchema).default([]),
    // Each entry must appear in the answer. A nested list means "any one of these".
    mustInclude: z
      .array(z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]))
      .default([]),
    mustNotInclude: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict()
  .refine((c) => c.answerable === c.evidence.length > 0, {
    message:
      "Answerable cases need evidence; unanswerable cases must have none",
  });

export type EvalCase = z.infer<typeof caseSchema>;
export type Evidence = z.infer<typeof evidenceSchema>;
export type CorpusDocument = { id: string; filename: string; text: string };

const EVALS_DIR = __dirname;

export async function loadCorpus(): Promise<CorpusDocument[]> {
  const dir = path.join(EVALS_DIR, "corpus");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".txt")).sort();
  return Promise.all(
    files.map(async (filename) => ({
      id: filename.replace(/\.txt$/, ""),
      filename,
      text: await readFile(path.join(dir, filename), "utf8"),
    })),
  );
}

export async function loadCases(): Promise<EvalCase[]> {
  const raw = JSON.parse(
    await readFile(path.join(EVALS_DIR, "cases.json"), "utf8"),
  ) as unknown;
  return z.array(caseSchema).parse(raw);
}

/**
 * Catches broken golden data before it produces misleading scores: unknown
 * documents, evidence that was edited out of the corpus, or evidence split
 * across a chunk boundary (so no single retrieved chunk could ever match it).
 */
export function validateDataset(
  cases: EvalCase[],
  corpus: CorpusDocument[],
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const chunksByFile = new Map(
    corpus.map((doc) => [doc.filename, chunkText(doc.text).map(normalize)]),
  );
  for (const c of cases) {
    if (seen.has(c.id)) problems.push(`${c.id}: duplicate case id`);
    seen.add(c.id);
    for (const evidence of c.evidence) {
      const chunks = chunksByFile.get(evidence.document);
      if (!chunks) {
        problems.push(`${c.id}: unknown document ${evidence.document}`);
        continue;
      }
      if (!chunks.some((chunk) => chunk.includes(normalize(evidence.text))))
        problems.push(
          `${c.id}: evidence not found inside any single chunk of ${evidence.document}`,
        );
    }
  }
  return problems;
}
