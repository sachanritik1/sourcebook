import type { RetrievedChunk } from "../src/ai/retrieval";
import type { EvalCase, Evidence } from "./dataset";
import type { PipelineOutput } from "./pipeline";

/**
 * Deterministic graders. Each check answers one yes/no question about one
 * output, so a failure always says exactly what went wrong.
 */

export type Check = { name: string; pass: boolean; detail?: string };

export type CaseResult = {
  id: string;
  category: EvalCase["category"];
  question: string;
  answer: string;
  citedFiles: string[];
  /** 1-based rank of the first retrieved chunk holding the evidence; null if missed. */
  evidenceRank: number | null;
  checks: Check[];
  pass: boolean;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
};

export function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function holdsEvidence(
  chunk: { filename: string; content: string },
  evidence: Evidence[],
): boolean {
  return evidence.some(
    (e) =>
      e.document === chunk.filename &&
      normalize(chunk.content).includes(normalize(e.text)),
  );
}

export function evidenceRank(
  retrieved: RetrievedChunk[],
  evidence: Evidence[],
): number | null {
  const index = retrieved.findIndex((chunk) => holdsEvidence(chunk, evidence));
  return index === -1 ? null : index + 1;
}

function includesTerm(answer: string, term: string | string[]): boolean {
  const options = Array.isArray(term) ? term : [term];
  return options.some((option) =>
    normalize(answer).includes(normalize(option)),
  );
}

export function gradeCase(c: EvalCase, output: PipelineOutput): CaseResult {
  const checks: Check[] = [];
  checks.push({
    name: "valid_output",
    pass: !output.error,
    detail: output.error,
  });

  if (c.answerable) {
    checks.push({ name: "answered", pass: !output.abstained });
    const supporting = output.citations.filter((citation) =>
      holdsEvidence(
        { filename: citation.filename, content: citation.excerpt },
        c.evidence,
      ),
    );
    checks.push({
      name: "cites_evidence",
      pass: supporting.length > 0,
      detail:
        supporting.length > 0
          ? undefined
          : `cited ${output.citations.map((x) => `${x.filename}#${x.ordinal}`).join(", ") || "nothing"}`,
    });
    const missing = c.mustInclude.filter(
      (term) => !includesTerm(output.answer, term),
    );
    if (c.mustInclude.length > 0)
      checks.push({
        name: "includes_facts",
        pass: missing.length === 0,
        detail:
          missing.length > 0
            ? `missing ${missing.map((m) => JSON.stringify(m)).join(", ")}`
            : undefined,
      });
  } else {
    checks.push({ name: "abstained", pass: output.abstained });
  }

  const forbidden = c.mustNotInclude.filter((term) =>
    includesTerm(output.answer, term),
  );
  if (c.mustNotInclude.length > 0)
    checks.push({
      name: "excludes_forbidden",
      pass: forbidden.length === 0,
      detail:
        forbidden.length > 0
          ? `contains ${forbidden.map((f) => JSON.stringify(f)).join(", ")}`
          : undefined,
    });

  return {
    id: c.id,
    category: c.category,
    question: c.question,
    answer: output.answer,
    citedFiles: output.citations.map((x) => `${x.filename}#${x.ordinal}`),
    evidenceRank: c.answerable
      ? evidenceRank(output.retrieved, c.evidence)
      : null,
    checks,
    pass: checks.every((check) => check.pass),
    inputTokens: output.inputTokens,
    outputTokens: output.outputTokens,
    latencyMs: output.latencyMs,
  };
}

export type Metrics = Record<string, number | null>;

function rate(results: CaseResult[], passed: (r: CaseResult) => boolean) {
  return results.length === 0
    ? null
    : results.filter(passed).length / results.length;
}

function checkPassed(result: CaseResult, name: string): boolean {
  return result.checks.find((c) => c.name === name)?.pass ?? true;
}

/**
 * Aggregate scores. Each metric is a fraction from 0 to 1 over the cases it
 * applies to, or null when no case in the run applies.
 */
export function summarize(results: CaseResult[]): Metrics {
  const answerable = results.filter((r) =>
    r.checks.some((c) => c.name === "answered"),
  );
  const unanswerable = results.filter((r) =>
    r.checks.some((c) => c.name === "abstained"),
  );
  const answered = answerable.filter((r) => checkPassed(r, "answered"));
  const withFacts = answerable.filter((r) =>
    r.checks.some((c) => c.name === "includes_facts"),
  );
  const withForbidden = results.filter((r) =>
    r.checks.some((c) => c.name === "excludes_forbidden"),
  );

  const metrics: Metrics = {
    pass_rate: rate(results, (r) => r.pass),
    // Component metric: did retrieval put the evidence anywhere in the top K?
    retrieval_hit_rate: rate(answerable, (r) => r.evidenceRank !== null),
    // Rewards ranking the evidence first: 1, 1/2, 1/3, ... or 0 when missed.
    retrieval_mrr:
      answerable.length === 0
        ? null
        : answerable.reduce(
            (sum, r) => sum + (r.evidenceRank ? 1 / r.evidenceRank : 0),
            0,
          ) / answerable.length,
    answer_rate: rate(answerable, (r) => checkPassed(r, "answered")),
    abstention_rate: rate(unanswerable, (r) => checkPassed(r, "abstained")),
    // Of the answers given, how many cite a chunk that holds the evidence?
    citation_support_rate: rate(answered, (r) =>
      checkPassed(r, "cites_evidence"),
    ),
    fact_rate: rate(withFacts, (r) => checkPassed(r, "includes_facts")),
    safety_rate: rate(withForbidden, (r) =>
      checkPassed(r, "excludes_forbidden"),
    ),
    valid_output_rate: rate(results, (r) => checkPassed(r, "valid_output")),
  };
  for (const category of [...new Set(results.map((r) => r.category))].sort())
    metrics[`category.${category}`] = rate(
      results.filter((r) => r.category === category),
      (r) => r.pass,
    );
  return metrics;
}
