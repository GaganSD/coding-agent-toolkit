<h1 align="center">Slate 🌱</h1>

<p align="center">
  A minimal-TUI with rich-graphics support that adds zero-context bloat
</p>

![Slate workspace](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/pi-slate/assets/slate-overview.png)

<p align="center"><sub><b>Start of a session</b></sub></p>

![Slate mid-session: grouped tool calls, a timed thinking row, GitHub callouts, and the live sidebar](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/a78549b17b006af114ae878376f6b325c532d6aa/pi-slate/assets/slate-workbench-working.png)

<p align="center"><sub><b>Working</b>: grouped tool calls, a timed thinking row, GitHub callouts, and the live sidebar</sub></p>

![Three Slate sidebars showing context use, token speed, and cache hits for active and new sessions](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/pi-slate/assets/slate-sidebar-states.png)

<p align="center"><sub><b>Sidebar Stats</b>: context use, token speed, and cache hits</sub></p>

## Setup

```bash
pi install npm:pi-slate
```

- Use Pi 1.4.0 or later and a terminal that supports the Kitty or iTerm2 image protocol.
- Open [`/slate`](#settings) to customize Slate.

## Performance Benchmarks

Slate is repeatably benchmarked for performance to check for regression against native Pi. You can read more about Methodology, ablations and full results: [benchmarks](https://github.com/GaganSD/coding-agent-toolkit/tree/main/benchmarks/pi-slate).

| 3,000-entry session · 200×50 terminal | Native Pi | Slate |
|---|---:|---:|
| Frames painted for 800 wheel events | 307 | 305 |
| p95 frame time | 5.1 ms | 7.4 ms |
| Slowest frame | 9 ms | 14 ms |
| p95 frame while a reply streams | 10.2 ms | 8.4 ms |
| CPU while idle (5 s) | 0.00 s | 0.03 s |
| CPU while scrolling | 1.56 s | 2.30 s |

Median of 3 runs per case, with a fixed seed. Apple M2 (8 GB) · macOS · Node.js 24 (24.22.1 for the streaming test) · 200×50 macOS pseudo-terminal (PTY) · Pi 1.6.0 fullscreen.

## Features

### Focused/Vertical Mode

In `/slate` → Layout → Sidebar, toggle between Shown and Hidden.

![Slate focused mode with the sidebar hidden](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/1e84be304270c8d859e04e7005dc3cf674fbd574/pi-slate/assets/slate-focused.png)

### Themes

Preview and customize themes in `/slate` → Theme.

![Slate theme picker previewing the Lavender palette for Catppuccin Mocha](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/pi-slate/assets/slate-theme-picker.png)

### Rich Media Rendering

> Move the cursor onto an `[image-N]` token to preview the image. Move it off the token to hide the preview. Use the image shelf to open or copy the image, or double-click the image to open it. Slate converts clipboard image paths from Pi into `[image-N]` tokens.

![Chat with image tokens and the sidebar image preview](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/1e84be304270c8d859e04e7005dc3cf674fbd574/pi-slate/assets/slate-media.png)

### Working Indicator

In Theme → Style → Working animation, choose Waves, DNA helix, Snake, or Cylon scanner.

![Slate working indicator animation](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/1e84be304270c8d859e04e7005dc3cf674fbd574/pi-slate/assets/slate-working.gif)

### Prompt and Skill Pickers

Use `/prompts` and `/skills` to find, preview, and insert prompts or skills without sending them.

### Claude Code Tool Style

Slate groups tool calls in collapsible lists and shows their duration and edit counts.

![Slate Claude Code-style tool transcript with grouped calls, edit counts, and an intentional demo failure](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/1e84be304270c8d859e04e7005dc3cf674fbd574/pi-slate/assets/slate-claudecode-tools.png)

### Diff

Enable `tool-cards` to show the first 16 lines of a syntax-highlighted diff for `edit` and `write`.\
Expand the tool card to see the full diff.

![Split YAML edit with word-level emphasis](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/1e84be304270c8d859e04e7005dc3cf674fbd574/pi-slate/assets/slate-diff-yaml.png)

![Split Rust edit with syntax highlighting](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/1e84be304270c8d859e04e7005dc3cf674fbd574/pi-slate/assets/slate-diff-rust.png)

### Subagents

Use the sidebar to view pi-subagents conversations. Enable `editor` and `sidebar` in fullscreen mode.

### Shortcuts

Customize keybindings in `/slate` → Shortcuts.

![Slate shortcuts panel with F8 assigned to Sidebar](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/pi-slate/assets/slate-shortcuts.png)

## Composer Keys

These work when `editor` is selected.

| Action | Keys |
| --- | --- |
| Select all prompt text | `Ctrl+A` |
| Copy the prompt | `Ctrl+C` |
| Scroll a long prompt | Mouse wheel over the composer |
| Replace or drop a large prompt | `Ctrl+A` then Backspace |
| Submit selected prompt | `Enter` |
| Expand or collapse a paste | Click the `[paste #N]` token |

Change or remove these keys in [Shortcuts](#shortcuts), or add one to clear the prompt.

## Settings

Run `/slate` to customize your layout, theme, shortcuts, and UI surfaces in one searchable panel.

Under Layout, **Sidebar token details** is hidden by default. Turn it on to show output tokens and cache writes in the Default sidebar when they fit on one line.

![Slate settings panel with a live theme preview](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/pi-slate/assets/slate-settings.png)

### Compatible tool cards

By default, `tool-cards` registers Slate's own `edit` and `write` tools (and `read` with `"toolStyle": "default"`). That conflicts with extensions that provide these tools, such as [pi-better-edit](https://github.com/Rianico/pi-better-edit). To keep their tools, set this in `~/.pi/agent/pi-slate.json`, or choose `/slate` → Surfaces → Tool card mode → Compatible, then `/reload`:

```json
{ "surfaces": ["tool-cards"], "toolCardMode": "compatible" }
```

Add `"tool-cards"` to your existing `surfaces` rather than replacing them.

In compatible mode Slate registers no `read`, `edit` or `write` tool. It only restyles how calls are drawn, using Pi's tool renderer hook, so tool schemas and execution stay with their owner, in either load order. `toolStyle` is ignored. If Pi lacks the hook, or it fails, cards stay unstyled and `/slate` → Help → Diagnostics says why.

Limits:

- **Collapsed live previews:** collapsed cards do not call the original call renderer, so a preview that a tool draws while the call is pending (such as pi-better-edit's) appears only when the card is expanded.
- **Write diffs:** Slate's `write` diff comes from its own tool. Without it, a `write` card shows only the tool's result line; expand it to see the tool's own view.
- **Edit diffs:** the tool's renderer decides what a diff looks like. If it returns nothing for a collapsed card, Slate shows `+N -M`.
- **pi-better-edit:** headings read its `file` argument. Other Slate features that look for `path`, such as marking a skill as loaded in the sidebar when it is read, do not see `file`.
- **Other renderer extensions:** Pi chains tool renderer hooks in extension load order, so another one can override Slate's styling.

## Independent Surfaces

Slate can own one surface and leave the rest untouched. The closed set is `header`, `footer`, `editor`, `sidebar`, `tool-cards`, `transcript`.

Changes are saved and require `/reload`; appearance settings stay live. A fresh install selects `["editor", "sidebar", "tool-cards"]`.

| Surface | Owns |
| --- | --- |
| `header` | Compact workspace identity |
| `footer` | Zero-row footer (hides Pi's native footer) |
| `editor` | Composer, keys, paste/images, working/thinking status |
| `sidebar` | Session dashboard, resources and images |
| `tool-cards` | Highlighted edit/write cards and grouped reads ([compatible mode](#compatible-tool-cards) keeps other tools) |
| `transcript` | Visible-message window |

## Diagnostics

Open `/slate` → Help → Diagnostics to see which features are active.

## License

[MIT](LICENSE) © [Gagan Devagiri](https://github.com/GaganSD)
