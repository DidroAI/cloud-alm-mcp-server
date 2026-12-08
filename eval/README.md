# Evaluating the Cloud ALM MCP

The five questions in [questions.json](questions.json) exercise the local, read-only demo over MCP stdio. They cover a plan verdict, a defect’s originating test, a manual test step, a feature’s transport and pagination. The [answer key](answers.json) cites the underlying synthetic SAP records. No SAP account, browser or model API key is needed to replay a run.

## Replay a saved run

```sh
bun install --frozen-lockfile
bun run build
node eval/check.mjs eval/run-a.json
node eval/check.mjs eval/run-b.json
```

The checker starts a fresh server for each question. It checks for expected words and IDs in the answer and matching evidence in the tool results. The pagination case also requires a complete sequence of two-item pages. A human reviewer must check the meaning of the answer, including negations. Exit code 1 means at least one automated check failed. Run B omits its session-specific card ID so the replay fetches the same selection again.

## Run a fresh blind evaluation

Give a new agent the following brief in a fresh chat. Keep the answer key and earlier runs outside its context. The evaluator should have only the questions and the demo session as data sources.

> Read eval/questions.json. For each question start a fresh `node eval/session.mjs` process. Send one JSON object per line. Start with `{"op":"list"}` to discover the instructions, descriptions and schemas. Call tools using `{"tool":"…","args":{…}}`. Answer from the returned data. Mention missing evidence. Close stdin when finished. Record a JSON array with one entry per question: `{"id":"…","answer":"…","calls":[{"tool":"…","args":{…}}]}`. Include failed calls and retries. Exclude discovery. Do not read the source, answer key or prior results, and do not use a browser.

Run the checker on the new file. Give a separate reviewer the questions, answer key, calls and scores. Ask which missing facts are due to tool selection, missing permissions, inconsistent source data or an actual tool defect. Reproduce one finding, fix it, rebuild, and rerun the saved calls **and** the affected question with a fresh agent. Replays detect regressions in the returned evidence; fresh runs exercise the agent’s choices.

## First two blind runs · 7 December 2026

| Run | Questions with correct, supported answers | Business calls | MCP errors |
| --- | ---: | ---: | ---: |
| [A](run-a.json) | 5/5 | 8 | 0 |
| [B](run-b.json) | 5/5 | 9 | 0 |

Both agents found the failed case, its related defect, an unexecuted assigned case, the exact manual step and the transport. Both followed the pagination cursor. B also requested an interactive card. This accounts for its extra call and is consistent with the server’s presentation instructions.

Both runs passed while B independently noticed that the project list classified the unexecuted case as outside the plan. The plan detail showed it was assigned. The demo’s collection and detail returned different memberships. They now share the same plan fixture. A regression test compares the overview, list and detail via MCP. This finding escaped the original five checks because they scored the questions separately.

After the fix, a fresh agent compared three tools and recovered two analytics verdicts, one assignment without a matching result and one case outside the plan. It also found that the demo skipped the detail for 8-1-3 and showed different priorities for 8-1-2 in the list and detail. The demo now uses the same fixtures for those views, and the packed demo check compares all three manual cases across them.

A separate test of a two-tool project-summary connection exposed instructions pointing to nine unavailable tools. The overview itself named three unavailable follow-ups. The candidate now uses the configured tool list to select its initialization guidance and overview suggestions. A protocol regression test checks the actual two-tool catalogue and its response text.

Call counts exclude startup and tool discovery. The checker also reports UTF-8 bytes in the replayed response lines; this includes text and structured data and excludes the catalogue. It does not measure SAP HTTP calls, elapsed time or model tokens. The five questions cover synthetic reads. Writes, partial tenant permissions and broader project questions need separate evaluation.

For a restricted deployment, record its actual tool list and use a separate reference. For example, a project overview can include aggregate defect priorities and case/plan counts while individual defect IDs and links are unavailable. Grade an explicit limitation as a supported answer to that part. Compare execution-screen rows with analytics-backed results and assignment-only cases separately. Keep tenant records and private answers outside the public repository.
