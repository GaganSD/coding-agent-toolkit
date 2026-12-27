<p align="center"><img src="./docs/images/header.svg" alt="coding-agent-toolkit: a small laptop showing the prompt /> π_, for Pi and Herdr" width="400" /></p>

<p align="center"><strong>A monorepo of benchmarked, context-efficient tools I've built for <a href="https://pi.dev">Pi Coding Agent</a> &amp; <a href="https://herdr.dev">Herdr Multiplexer</a></strong></p>

<p align="center">
  <a href="https://github.com/GaganSD/coding-agent-toolkit/actions/workflows/publish.yml"><img src="https://img.shields.io/github/actions/workflow/status/GaganSD/coding-agent-toolkit/publish.yml?branch=main&style=flat-square&label=CI&color=10b981&labelColor=18181b" alt="CI Status" /></a>
  <a href="https://pi.dev"><img src="https://img.shields.io/badge/pi-%3E%3D1.0.0-27272a?style=flat-square&labelColor=18181b" alt="Pi >= 1.0.0" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-27272a?style=flat-square&labelColor=18181b" alt="License: MIT" /></a>
  <a href="https://gagansd.github.io/coding-agent-toolkit/badges/npm-downloads.json"><img src="https://gagansd.github.io/coding-agent-toolkit/badges/npm-downloads.svg" alt="npm downloads: 11.35k per month (November 2026), 32.5k per month (December 2026), all five Pi extensions combined. Live count: https://gagansd.github.io/coding-agent-toolkit/badges/npm-downloads.json" /></a>
</p>

---

## Pi extensions

All extensions need Pi Coding Agent `>=1.0.0`. Each one lists how many tokens it adds to every model request.

### [pi-slate](./pi-slate/)

Minimal terminal UI for Pi Coding Agent, with split sidebars, media previews and near-native performance.

_(0 tokens overhead)_

```bash
pi install npm:pi-slate
```

<p align="center"><img src="./pi-slate/assets/slate-workbench-working.png" alt="pi-slate mid-session: grouped tool calls, a timed thinking row, callouts, and a live sidebar with context, speed and cache stats" width="900" /></p>

Scrolling a 3,000-message session with every Slate surface on, both at rest and while the agent is streaming a reply and running a tool:

| | Pi Coding Agent | With Slate |
| :--- | ---: | ---: |
| Frames painted for 800 scroll events, at rest | 307 | 305 |
| Frames painted for 800 scroll events, agent working | 388 | 387 |
| 95th-percentile frame, agent working | 10.2 ms | 8.4 ms |
| Slowest frame, at rest | 9 ms | 14 ms |
| CPU time, agent working | 3.10 s | 3.21 s |
| CPU time over 5 s idle | 0.00 s | 0.03 s |

<p><sub><a href="./benchmarks/pi-slate/README.md">Slate benchmarks</a></sub></p>

---

### [pi-subagents](./pi-subagents/)

Tiny subagent harness with over 80% less token overhead, built to stay token-efficient. Designed specifically for frontier/newer models, it draws on Richard Sutton's The Bitter Lesson: the model inherits the harness.

_(1,123 tokens overhead)_

```bash
pi install npm:@gagansd/pi-subagents
```

Benchmarked against a popular subagent package on different multi-step workflows. .


| | `pi-subagents` | `@gagansd/pi-subagents` | |
| :--- | ---: | ---: | ---: |
| Package size | 11.6 MB | 103 KB | 99% smaller |
| Tokens per run, Kimi-K3 | 639k | 331k | 48% fewer |
| Tokens per run, Grok-4.6 | 979k | 256k | 74% fewer |

<p><sub>Method, scripts and scoring: <a href="./benchmarks/pi-subagents/README.md">pi-subagents benchmarks</a>.</sub></p>

---

### [pi-web-search](./pi-web-search/)

Cited web and code search that works without API keys, with optional result ranking.

_(383 tokens overhead)_

```bash
pi install npm:@gagansd/pi-web-search
```

<p align="center"><img src="./docs/images/web-search-sources.svg" alt="How pi-web-search works: one search tool queries the web (Exa, Parallel, Brave), code (grep.app, Sourcegraph, Context7, GitHub) and URLs (a direct reader, GitHub pages, Jina Reader), optionally ranks the results with a decision model such as Jev, and returns compact cited results." width="900" /></p>

Compared with the most popular web access package, `npm:pi-web-access`, on the same searches and pages:

| | `pi-web-access` | `@gagansd/pi-web-search` | |
| :--- | ---: | ---: | ---: |
| Tool definition and prompt | 1,124 tokens | 383 tokens | 66% smaller |
| Typical search result | 1,470 tokens | 1,014 tokens | 31% smaller |
| Pages read, of 102 | 91 | 97 (95 locally) | 6 more pages |

<p><sub>pi-web-search 0.5.0, November 2026.</sub></p>

---

### [pi-ask](./pi-ask/)

An interactive TUI tool that lets the agent ask you before it decides.

_(519 tokens overhead)_

```bash
pi install npm:@gagansd/pi-ask
```

<p align="center"><img src="./pi-ask/assets/multi.png" alt="pi-ask showing a multi-select question in the terminal" width="700" /></p>

---

### [pi-automode](./pi-automode/)

Permission gate for Pi Coding Agent: command/path rules, optional thresholded safety review, local approvals, and protected-path blocks using SystemOne models and deterministic rules.

_(0 tokens overhead)_

```bash
pi install npm:@gagansd/pi-automode
```

<p align="center"><img src="./docs/images/automode-flow.svg" alt="How pi-automode decides: every tool call is checked against local rules. Blocklisted commands and protected paths are blocked; allowlisted commands and workspace edits run. Anything else goes to an optional safety review, which lets safe actions run and asks you about the rest: allow once, always allow, or decline." width="860" /></p>

---

## Herdr mods

### Insights

See where your tokens go across Pi Coding Agent, Codex, Claude Code and OpenCode: model rankings, usage trends and an activity heatmap. Everything stays on your machine, with no account.

<p align="center"><img src="./herdr-insights/preview.png" alt="Insights dashboard in Herdr with token totals, model rankings and an activity heatmap" width="800" /></p>

To install, give this to your coding agent (needs [Herdr](https://herdr.dev) and Node.js `>=22.15`):

```text
Install Herdr Insights by following
https://github.com/GaganSD/coding-agent-toolkit/blob/main/herdr-insights/INSTALL.md
```

---

## Design Principles

- **Minimal by design**: small tools, small schemas, and as little of the agent's context window as possible.
- **Keyless by default**: web and code search work without API keys, and Insights reads local session files without an account.
- **Native integration**: Best-effort internal package use to avoid supply-chain risk. Use Pi and Herdr's own tools where possible to avoid redundancy.

---
[MIT](./LICENSE) © [Gagan Devagiri](https://github.com/GaganSD)
