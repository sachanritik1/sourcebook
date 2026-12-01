import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { createAnswerProvider } from "../src/ai/answers";
import { createEmbeddingProvider } from "../src/ai/embeddings";
import { loadCases, loadCorpus, validateDataset } from "./dataset";
import { gradeCase, summarize, type CaseResult, type Metrics } from "./graders";
import { askQuestion, buildIndex } from "./pipeline";

const USAGE = `Usage: npm run eval -- [options]

  --top-k <n>          Chunks retrieved per question (default 5, like the API)
  --only <text>        Run cases whose id or category contains <text>; skips the baseline gate
  --tolerance <x>      Allowed drop below the baseline per metric (default 0)
  --update-baseline    Save this run as the baseline for the current models
  --help               Show this message

Providers come from the same environment variables as the API:
EMBEDDING_PROVIDER, LLM_PROVIDER, LLM_MODEL, OPENAI_API_KEY.`;

type Baseline = {
  models: { embedding: string; answer: string };
  topK: number;
  metrics: Metrics;
  passingCases: string[];
};

const EVALS_DIR = __dirname;

function pct(value: number | null | undefined): string {
  return value === null || value === undefined
    ? "   n/a"
    : `${(value * 100).toFixed(1).padStart(5)}%`;
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      "top-k": { type: "string", default: "5" },
      only: { type: "string" },
      tolerance: { type: "string", default: "0" },
      "update-baseline": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const topK = Number(values["top-k"]);
  const tolerance = Number(values.tolerance);
  if (!Number.isInteger(topK) || topK < 1 || topK > 10)
    throw new Error("--top-k must be an integer from 1 to 10");
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1)
    throw new Error("--tolerance must be between 0 and 1");

  const corpus = await loadCorpus();
  const allCases = await loadCases();
  const problems = validateDataset(allCases, corpus);
  if (problems.length > 0) {
    console.error(
      "Dataset problems:\n" + problems.map((p) => `  - ${p}`).join("\n"),
    );
    return 2;
  }
  const filter = values.only;
  const cases = filter
    ? allCases.filter(
        (c) => c.id.includes(filter) || c.category.includes(filter),
      )
    : allCases;
  if (cases.length === 0) throw new Error(`No cases match --only ${filter}`);

  const embeddings = createEmbeddingProvider();
  const answers = createAnswerProvider();
  console.log(
    `Sourcebook evals: ${cases.length} cases, ${corpus.length} documents, ` +
      `embeddings=${embeddings.model}, answers=${answers.model}, topK=${topK}\n`,
  );

  const index = await buildIndex(corpus, embeddings);
  const results: CaseResult[] = [];
  // Sequential on purpose: keeps provider rate limits and output order simple.
  for (const c of cases) {
    const output = await askQuestion(
      c.question,
      index,
      embeddings,
      answers,
      topK,
    );
    const result = gradeCase(c, output);
    results.push(result);
    const failed = result.checks.filter((check) => !check.pass);
    console.log(
      `${result.pass ? "PASS" : "FAIL"}  ${result.id.padEnd(30)} ${result.category.padEnd(12)} ` +
        `rank=${String(result.evidenceRank ?? "-").padEnd(2)} ${truncate(result.answer, 70)}`,
    );
    for (const check of failed)
      console.log(
        `        ✗ ${check.name}${check.detail ? `: ${check.detail}` : ""}`,
      );
  }

  const metrics = summarize(results);
  console.log("\nMetrics");
  for (const [name, value] of Object.entries(metrics))
    console.log(`  ${name.padEnd(24)} ${pct(value)}`);

  const inputTokens =
    index.inputTokens + results.reduce((s, r) => s + r.inputTokens, 0);
  const outputTokens = results.reduce((s, r) => s + r.outputTokens, 0);
  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const costUsd =
    (index.inputTokens * embeddings.usdPerMillionTokens +
      results.reduce(
        (s, r) =>
          s +
          r.inputTokens * answers.inputUsdPerMillionTokens +
          r.outputTokens * answers.outputUsdPerMillionTokens,
        0,
      )) /
    1_000_000;
  console.log(
    `  ${"tokens".padEnd(24)} ${inputTokens} in / ${outputTokens} out (~$${costUsd.toFixed(4)})`,
  );
  console.log(
    `  ${"latency p50 / max".padEnd(24)} ${latencies[Math.floor(latencies.length / 2)]} / ${latencies.at(-1)} ms`,
  );

  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const resultsDir = path.join(EVALS_DIR, "results");
  await mkdir(resultsDir, { recursive: true });
  const reportPath = path.join(resultsDir, `${runId}.json`);
  await writeFile(
    reportPath,
    JSON.stringify(
      {
        runId,
        models: { embedding: embeddings.model, answer: answers.model },
        topK,
        filter: filter ?? null,
        metrics,
        results,
      },
      null,
      2,
    ),
  );
  console.log(`\nFull report: ${path.relative(process.cwd(), reportPath)}`);

  const baselinePath = path.join(
    EVALS_DIR,
    "baselines",
    `${embeddings.model}__${answers.model}.json`.replace(/[^\w.-]/g, "_"),
  );
  const current: Baseline = {
    models: { embedding: embeddings.model, answer: answers.model },
    topK,
    metrics,
    passingCases: results.filter((r) => r.pass).map((r) => r.id),
  };

  if (values["update-baseline"]) {
    if (filter) throw new Error("Run the full suite to update a baseline");
    await writeFile(baselinePath, JSON.stringify(current, null, 2) + "\n");
    console.log(
      `Baseline saved: ${path.relative(process.cwd(), baselinePath)}`,
    );
    return 0;
  }
  if (filter) {
    console.log("Filtered run: baseline gate skipped.");
    return 0;
  }

  let baseline: Baseline;
  try {
    baseline = JSON.parse(await readFile(baselinePath, "utf8")) as Baseline;
  } catch {
    console.log(
      `No baseline for these models. Save one with: npm run eval -- --update-baseline`,
    );
    return 0;
  }
  if (baseline.topK !== topK)
    console.log(
      `Note: baseline used topK=${baseline.topK}; this run used ${topK}.`,
    );

  const regressions = Object.entries(baseline.metrics).filter(
    ([name, expected]) =>
      expected !== null && (metrics[name] ?? 0) < expected - tolerance,
  );
  const passing = new Set(current.passingCases);
  const newlyFailing = baseline.passingCases.filter((id) => !passing.has(id));
  const newlyPassing = current.passingCases.filter(
    (id) => !baseline.passingCases.includes(id),
  );

  console.log(`\nBaseline: ${path.relative(process.cwd(), baselinePath)}`);
  if (newlyPassing.length)
    console.log(`  Newly passing: ${newlyPassing.join(", ")}`);
  if (newlyFailing.length)
    console.log(`  Newly failing: ${newlyFailing.join(", ")}`);
  for (const [name, expected] of regressions)
    console.log(
      `  Regression: ${name} ${pct(metrics[name])} < baseline ${pct(expected)}`,
    );
  if (regressions.length > 0) {
    console.log("Eval gate FAILED.");
    return 1;
  }
  console.log(
    newlyPassing.length
      ? "Eval gate passed. Scores improved: consider --update-baseline."
      : "Eval gate passed.",
  );
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error);
    process.exit(2);
  },
);
