# Insights

A [Herdr](https://herdr.dev) dashboard for coding-agent token usage. It reads local sessions from Pi Coding Agent, Codex, Claude Code, OpenCode and Antigravity.

![Insights dashboard with token totals, model rankings and an activity heatmap](preview.png)

![Insights token history chart](preview-history.png)

## Install

Requires a running Herdr and Node.js 22.15 or later. Give this to your coding agent:

```text
Install Herdr Insights by following
https://github.com/GaganSD/coding-agent-toolkit/blob/main/herdr-insights/INSTALL.md
```

Or install from a clone:

```bash
git clone https://github.com/GaganSD/coding-agent-toolkit.git
cd coding-agent-toolkit
npm run install:local --prefix herdr-insights
```

The installer copies the mod and leaves layouts, keys, tabs, terminals and usage data untouched. Open **Insights** from the command palette (search "Insights") to open a dashboard tab, or pick **Insights in a window** to open it in a floating window. `-- --open` opens a tab after install.

The shipped `keys.json` is an optional suggestion for a `ctrl-shift-i` shortcut that opens or focuses an Insights tab. Merge it into your `keys.json` following Herdr's `AGENTS.md` ("Layouts and mods other people made", step 4), asking before replacing a key already in use; the installer never writes `keys.json`.

For an optional **Insights** button beside the native tabs, add `-- --toolbar`:

```bash
npm run install:local --prefix herdr-insights -- --toolbar
```

The toolbar button focuses the current space's existing Insights tab, or opens one. The floating window closes with **Close** or Esc; in the window or a focused tab, `w`/`m`/`y`/`a` switch the period, `[`/`]` step the year, `r` refreshes and `s` opens settings. **Insights in a window** remembers its position, but it does not reopen on the next Herdr start.

## Use

- Compare models and providers over a selected period.
- See a stacked usage chart, a daily heatmap, totals and streaks.
- Count usage from your other Herdr machines. Select **All machines**, **This computer** or one machine. Each machine needs Node.js 22.15 or later on its login shell `PATH`. If one host has two Herdr names, Insights counts its usage twice. Turn one name off in **Settings > Remote machines**.
- Open **Settings** to choose sources, edit paths, show cached tokens, or change the palette.

The OpenCode source reads both v1 and v2 local databases automatically. Insights
attributes OpenCode 2 compaction usage to the session's model at the time, falling
back to its configured model. It adds tokens without counting an assistant message.

## Privacy

- Insights makes no network requests and uploads nothing.
- It stores token counts and metadata only, never prompt or response text.
- It never changes your session files.
- On other Herdr machines, a collector runs locally and sends back usage rows only.

Usage data lives in `~/.config/herdr-app/data/insights/`.

## More

- [INSTALL.md](INSTALL.md): install steps for agents
- [RECIPE.md](RECIPE.md): rebuild specification
- [Codex accounting](https://github.com/GaganSD/coding-agent-toolkit/blob/main/docs/herdr-insights-codex-accounting.md): how Insights counts Codex usage, and its known limits
- [Development guide](https://github.com/GaganSD/coding-agent-toolkit/blob/main/docs/herdr-insights-development.md)
