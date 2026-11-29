# pi-web-search benchmarks

Run from `benchmarks/pi-web-search` with Node 24. Install once with `npm ci --ignore-scripts`, here and in `../../pi-web-search`, because the harness imports the package source.
Pass `--extension=../../pi-web-search` to measure this checkout, or another package directory.
Published aggregates are in [`results/0.5.0.md`](results/0.5.0.md).

| Measure | Command | Private input |
| --- | --- | --- |
| Context cost: declaration and prompt tokens, plus result tokens for shared keyless Exa evidence | `npm run research:record -- --live --only=context` | `research/inputs/searches.txt` |
| URL reading: live page reads, split into local and Jina | `npm run research:urls -- --live` | `research/inputs/urls.txt` |
| Context7: rank-1 and top-3 library accuracy | `npm run research:context7 -- --live` | `research/inputs/context7-labels.json` |
| Real tasks: tool calls, failures and total model tokens | `npm run research:record -- --live --only=tasks --model=<provider>/<model>` | `research/inputs/tasks.jsonl` |

Add `--competitor=<pi-web-access checkout>` for a side-by-side run, and `--version=<lane>` to keep lanes separate.
Inputs default to `research/inputs/`; `--draft` reads `research/inputs-draft/`. Results, captures and transcripts stay under ignored `research/results/` or `research/draft-results/`.
Replay a completed record with `npm run research:offline` and the same options; it denies network access and fails on a missing recording.

Checks: `npm run research:brave -- --live` sends two Brave requests. `npm run research:offtopic -- --check-fixtures` validates the off-topic fixtures; add `--live --model=<provider>/<model>` for the billed classifier check. `npm test` runs the harness tests.
