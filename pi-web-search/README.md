# pi-web-search

Cited web and code search for Pi Coding Agent that works without API keys, with optional result ranking. One `search` tool covers the web, code, library docs and URLs.

<p align="center"><img src="https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/docs/images/web-search-sources.svg?sanitize=true" alt="How pi-web-search works: one search tool queries the web (Exa, Parallel, Brave), code (grep.app, Sourcegraph, Context7, GitHub) and URLs (a direct reader, GitHub pages, Jina Reader), optionally ranks the results with a decision model such as Jev, and returns compact cited results." width="900" /></p>

## Install

```bash
pi install npm:@gagansd/pi-web-search
```

Run `/reload`. The default sources need no key. Run `/web-search` to add keys or change settings.

## Benchmark

Compared with the most popular web access package, `npm:pi-web-access`:

| | `pi-web-access` | `@gagansd/pi-web-search` | |
| :--- | ---: | ---: | ---: |
| Tool definition and prompt | 1,124 tokens | 383 tokens | 66% smaller |
| Typical search result | 1,470 tokens | 1,014 tokens | 31% smaller |
| Pages read, of 102 | 91 | 97 (95 locally) | 6 more pages |

<p><sub>Measured on 2026-11-29 with the same searches and URLs. Neither tool ranked results, so this measures context cost and page reading, not search quality. <a href="https://github.com/GaganSD/coding-agent-toolkit/blob/main/benchmarks/pi-web-search/results/0.5.0.md">Method and full results</a>.</sub></p>

## Use

Open `/web-search` to turn the search tool on or off, manage accounts, change ranking, or check **Status**.

The agent sends exactly one of `query`, `urls` or `ref`:

```text
{ "query": "AbortSignal.timeout" }
{ "query": "useSyncExternalStore repo:vercel/next.js", "scope": "code" }
{ "urls": ["https://example.com/docs"] }
{ "ref": "<resultId>:1", "find": "timeout" }
```

| Field | Use |
| --- | --- |
| `query` | One query, or up to three |
| `scope` | `web` (default), `code` or `both` |
| `recency`, `domains` | Filter web results by date or site |
| `urls` | Read up to 20 known pages |
| `ref` | Read a stored result again, without a network request |
| `effort` | `fast` (default) or `thorough`. Thorough queries several sources at once. |

In codemode, search in parallel and return only passages from the first two unique URLs:

```js
const queries = ["AbortSignal timeout", "AbortSignal any", "AbortController examples"];
const results = await Promise.all(queries.map(query => tools.search({ query })));
const urls = [...new Set(results.flatMap(r => (r.searchResults ?? []).map(hit => hit.url)).filter(Boolean))].slice(0, 2);
if (!urls.length) return [];
const pages = await tools.search({ urls });
return (pages.searchResults ?? []).map(hit => hit.citedText).filter(Boolean);
```

## Sources

| Scope | Default order | Optional |
| --- | --- | --- |
| Web | Exa, then Parallel | ChatGPT (plan quota), Brave (key required) |
| Code | grep.app, Sourcegraph, then GitHub (token required) | Context7 library docs |
| URLs | Local reader, with Jina Reader as fallback | |

If a source returns nothing or fails, the tool tries the next one.

## Ranking

Ranking is off by default and applies to `thorough` searches. You can select any decision model that Pi registers, for example Jev. The model ranks results. It hides results that it confidently flags as harmful or as prompt injection. It also judges whether the evidence answers the query. Pi uses your existing login, so you need no extra key. Open `/web-search` → **Classifier** to select a model.

## Data handling

- Each source receives the queries that the tool sends to it.
- An optional decision model receives the query and the result titles, URLs and excerpts.
- The tool never sends your workspace files or session history.
- Search results are untrusted content.

Full settings, credentials and limits: [configuration](docs/configuration.md) · [efficiency](docs/efficiency.md) · [ranking](docs/research.md).
