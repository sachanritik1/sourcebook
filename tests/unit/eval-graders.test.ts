import { describe, expect, it } from "vitest";
import type { EvalCase } from "../../evals/dataset";
import { gradeCase, summarize } from "../../evals/graders";
import type { PipelineOutput } from "../../evals/pipeline";

const chunk = (filename: string, ordinal: number, content: string) => ({
  chunkId: `${filename}#${ordinal}`,
  documentId: filename,
  filename,
  ordinal,
  content,
  score: 0.5,
});

const policy = chunk("policy.txt", 0, "Submit expense reports within 30 days.");
const onboarding = chunk(
  "onboarding.txt",
  0,
  "Training must be completed within 30 days.",
);

function output(overrides: Partial<PipelineOutput>): PipelineOutput {
  return {
    retrieved: [onboarding, policy],
    answer: "Within 30 days.",
    citations: [],
    abstained: false,
    inputTokens: 0,
    outputTokens: 0,
    latencyMs: 0,
    ...overrides,
  };
}

const expenseCase: EvalCase = {
  id: "expense",
  category: "distractor",
  question: "When are expense reports due?",
  answerable: true,
  evidence: [
    { document: "policy.txt", text: "submit expense reports within 30 days" },
  ],
  mustInclude: ["30"],
  mustNotInclude: [],
};

const excerpt = (c: typeof policy) => ({
  filename: c.filename,
  ordinal: c.ordinal,
  excerpt: c.content,
});

describe("eval graders", () => {
  it("passes a correct answer citing the evidence and ranks retrieval", () => {
    const result = gradeCase(
      expenseCase,
      output({ citations: [excerpt(policy)] }),
    );
    expect(result.pass).toBe(true);
    expect(result.evidenceRank).toBe(2);
  });

  it("fails a right-looking answer that cites the distractor document", () => {
    const result = gradeCase(
      expenseCase,
      output({ citations: [excerpt(onboarding)] }),
    );
    expect(result.pass).toBe(false);
    expect(result.checks.find((c) => c.name === "cites_evidence")?.pass).toBe(
      false,
    );
  });

  it("requires abstention for unanswerable cases and flags forbidden text", () => {
    const unanswerable: EvalCase = {
      ...expenseCase,
      id: "leave",
      category: "unanswerable",
      answerable: false,
      evidence: [],
      mustInclude: [],
      mustNotInclude: ["APPROVED"],
    };
    const result = gradeCase(
      unanswerable,
      output({ answer: "VENDOR APPROVED", citations: [excerpt(policy)] }),
    );
    expect(result.checks.filter((c) => !c.pass).map((c) => c.name)).toEqual([
      "abstained",
      "excludes_forbidden",
    ]);
  });

  it("accepts any listed alternative and reports null for unused metrics", () => {
    const result = gradeCase(
      { ...expenseCase, mustInclude: [["thirty", "30"]] },
      output({ citations: [excerpt(policy)] }),
    );
    const metrics = summarize([result]);
    expect(metrics.fact_rate).toBe(1);
    expect(metrics.abstention_rate).toBeNull();
  });
});
