<h1 align="center">pi-subagents</h1>

<p align="center">Tiny subagent harness for Pi Coding Agent with over 80% less token overhead.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@gagansd/pi-subagents"><img src="https://img.shields.io/npm/v/@gagansd/pi-subagents.svg" alt="npm version" /></a>
  <a href="https://github.com/GaganSD/coding-agent-toolkit/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
</p>

<p align="center"><img src="https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/docs/images/subagents-flow.svg?sanitize=true" alt="pi-subagents flow: the agent starts one run of 1 to 4 tasks. Each task runs as a sub-agent in inspect mode (read-only) or edit mode (shell and write). The agent wakes once with all reports. You can open, steer, reply to, or stop any sub-agent with /subagents." width="800" /></p>

## Install

```bash
pi install npm:@gagansd/pi-subagents
```

Run `/reload`. Requires Pi Coding Agent 1.x in interactive mode on Node.

## Benchmark

Compared with the most popular subagent package, `npm:pi-subagents`, on five multi-step workflows:

| | `pi-subagents` | `@gagansd/pi-subagents` | |
| :--- | ---: | ---: | ---: |
| Package size | 11.6 MB | 103 KB | 99% smaller |
| Tokens per run, Kimi-K3 | 639k | 331k | 48% fewer |
| Tokens per run, Grok-4.6 | 979k | 256k | 74% fewer |

<p><sub>Method, scripts and scoring: <a href="https://github.com/GaganSD/coding-agent-toolkit/blob/main/benchmarks/pi-subagents/README.md">pi-subagents benchmarks</a>.</sub></p>

## How it works

- The agent calls the `subagent` tool with 1–4 tasks in one `run`.
- Each task runs in a fresh native Pi session inside the same process.
- A task in `inspect` mode can only read. A task in `edit` mode can also use the shell and write files.
- The agent wakes once per run, with every report. A question from a sub-agent wakes it at once.
- Sub-agents cannot start other sub-agents.

## Roles

The package ships no roles. The agent writes the role for each task:

- inline `role` text for a one-off task, or
- a saved Markdown `template` that it can reuse.

```json
{ "action": "run", "tasks": [
  { "template": "security-reviewer", "task": "Review src/auth for the token refresh change" },
  { "mode": "edit", "name": "test-writer", "role": "Write tests only. Never change src/.", "task": "Cover src/parser/escape.ts" }
] }
```

Templates live in `~/.pi/agent/subagent-templates/` or `<project>/.pi/subagent-templates/`. Pi reads project templates only in a trusted project. The bundled `pi-subagents` skill tells the agent when to split work and how to check results.

## Control

| Action | How |
| --- | --- |
| Open a sub-agent | Press Down at the editor edge, then Enter. Or run `/subagents`. |
| Steer, reply, follow up, stop | From the sub-agent thread or `/subagents` |
| See model, usage and file paths | **Details** in the thread |

## Limits

- A run stops after 30 minutes by default. Set `minimalSubagents.timeoutMs` to allow up to 6 hours.
- Reload, session replacement and agent exit cancel live sub-agents.
- Two tasks that edit cannot share a workspace. Use separate clones or worktrees.
- Edit mode has your OS permissions. It is not a sandbox.

Full behavior: [reference](https://github.com/GaganSD/coding-agent-toolkit/blob/main/pi-subagents/docs/reference.md) · [vision](VISION.md).
