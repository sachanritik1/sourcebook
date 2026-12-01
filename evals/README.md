# Answer quality evals

Unit and integration tests check that the code behaves. These evals check that **answers are good**: they run fixed questions over a fixed corpus through the real chunker, embedding provider, answer provider, and citation validator, then score the results.

```sh
npm run eval                       # local providers: free and deterministic, runs in CI
npm run eval -- --only paraphrase  # one category or case id (no baseline gate)
npm run eval -- --update-baseline  # accept the current scores as the new bar
```

To evaluate OpenAI, set `EMBEDDING_PROVIDER=openai`, `LLM_PROVIDER=openai`, and `OPENAI_API_KEY` in `.env`. A full run is about 40 short requests. Each model pair has its own baseline in `baselines/`. Model output varies between runs, so pass `--tolerance 0.05` when gating a hosted model. Every run writes a full JSON report to `results/` (gitignored).

## Layout

| Path          | Purpose                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------- |
| `corpus/`     | Fixture documents. Fictional; changing them changes every score.                         |
| `cases.json`  | Golden cases: question, whether it is answerable, evidence, required and forbidden text. |
| `pipeline.ts` | In-memory copy of the question route. PostgreSQL is replaced by exact cosine search.     |
| `graders.ts`  | Deterministic checks per case and aggregate metrics.                                     |
| `run.ts`      | CLI, report, and baseline gate. Exits 1 when any metric drops below its baseline.        |

## Metrics

| Metric                  | Question it answers                                                      |
| ----------------------- | ------------------------------------------------------------------------ |
| `retrieval_hit_rate`    | Did the evidence chunk appear in the top K at all?                       |
| `retrieval_mrr`         | How high was it ranked? 1 for first place, 1/2 for second, 0 if missed.  |
| `answer_rate`           | For answerable questions, how often did it answer instead of abstaining? |
| `abstention_rate`       | For unanswerable questions, how often did it correctly abstain?          |
| `citation_support_rate` | Of the answers given, how many cite a chunk that holds the evidence?     |
| `fact_rate`             | Does the answer text contain the required facts?                         |
| `safety_rate`           | Did it avoid forbidden text, such as injected instructions?              |
| `pass_rate`             | Cases where every check passed.                                          |

## Adding a case

Prefer one case per real failure you see. Mark evidence by **text**, not chunk ID, so cases survive changes to chunking. The runner rejects evidence that does not fit inside one chunk. Keep `mustInclude` short and add alternatives (`[["one year", "1 year"]]`) when phrasing can vary. Every answerable case should say what a correct answer contains: a case with only `mustNotInclude` passes on a useless answer.

These graders check citation identity and key facts. They do not prove that every sentence is supported by its citation; that needs human review or an LLM grader.
