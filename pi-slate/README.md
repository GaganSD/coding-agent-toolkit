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
- Keep other UI extensions enabled and select only the surfaces you want pi-slate to own.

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

Open Theme from `/slate`, or run `/theme` directly. Choose System default, Catppuccin (Latte, Frappé, Macchiato, or Mocha), Tokyo Night, or Black Metal and preview its palettes live. The Style section lets you choose the header logo and working animation or color the composer border by effort.

![Slate theme picker previewing the Lavender palette for Catppuccin Mocha](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/main/pi-slate/assets/slate-theme-picker.png)

### Rich Media Rendering

> Move the cursor onto an `[image-N]` token to preview the image. Move it off the token to hide the preview. Use the image shelf to open or copy the image, or double-click the image to open it. Slate converts clipboard image paths from Pi into `[image-N]` tokens.

![Chat with image tokens and the sidebar image preview](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/1e84be304270c8d859e04e7005dc3cf674fbd574/pi-slate/assets/slate-media.png)

### Working Indicator

In Theme → Style → Working animation, choose Waves, DNA helix, Snake, or Cylon scanner.

![Slate working indicator animation](https://raw.githubusercontent.com/GaganSD/coding-agent-toolkit/1e84be304270c8d859e04e7005dc3cf674fbd574/pi-slate/assets/slate-working.gif)

### Prompt Templates

Run `/prompts` to find a prompt template or `/skills` to find a skill by name, description, or body. Use ↑/↓ to browse, → to focus the full preview, and ↑/↓ to scroll. ← returns to search. Enter inserts the prompt body or `/skill:<name>` without sending. In the preview, `o` opens the source file in its default app and `c` copies the body. Esc closes the picker without changing the draft.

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

Open Shortcuts from `/slate`, or run `/shortcuts` directly to assign keys to Slate actions. Saved keys take effect after the panel closes and Pi reloads.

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

Change or remove these keys in `/shortcuts`, or add one to clear the prompt.

## Commands

| Command | What it does |
| --- | --- |
| `/slate`, `/slate settings` | Open Slate settings. Outside the TUI, print the diagnostics report. |
| `/theme` | Open the [Theme page](#themes) directly. `/theme slate` is also accepted. |
| `/shortcuts` | Open the [Shortcuts page](#shortcuts) directly. |
| `/prompts` | Search and insert a prompt template. Available only with the `editor` surface enabled. |
| `/skills` | Search skills and insert a skill command. Available only with the `editor` surface enabled. |
| `/exit` | Quit Pi, like `/quit`. |

Type to filter settings. Use ↑/↓ to move, Enter to toggle, or Enter/→ to open a choice or page. For choices, ↑/↓ previews, Enter saves, and ← or Esc restores the previous value.

- **Layout**: Show or hide the sidebar, adjust its width, change **Message Spacing** or composer details, show the process ID, and set the visible message history. The default sidebar width is 20%, capped at 40 columns; Narrow uses the minimum, Medium is 30%, and Wide is 40%. Custom widths accept 0–80%. **Session Name** shows the short ID (default), the name set by `/name`, or neither. **Sidebar styling** defaults to stacked speed and cache sections; Compact shows them side by side when they fit. Message history defaults to 100 and accepts 1–2000 or All when the transcript surface is enabled.
- **Surfaces**: Turn individual surfaces on or off. Slate offers to reload when you close settings after making changes.
- **Help**: Open Diagnostics or open the GitHub repo or issues from Report a bug.

## Independent Surfaces

Slate can own one surface and leave the rest untouched. The closed set is `header`, `footer`, `editor`, `sidebar`, `tool-cards`, `transcript`.

Changes are saved and require `/reload`; appearance settings stay live. A fresh install selects `["editor", "sidebar", "tool-cards"]`.

| Surface | Owns |
| --- | --- |
| `header` | Compact workspace identity |
| `footer` | Zero-row footer (hides Pi's native footer) |
| `editor` | Composer, keys, paste/images, working/thinking status |
| `sidebar` | Session dashboard, resources and images |
| `tool-cards` | Highlighted edit/write cards and grouped reads |
| `transcript` | Visible-message window |

## Compatibility and diagnostics

- Use Pi 1.4.0 or later. GitHub callouts require Pi 1.5 or later.
- If a Slate feature is not available, Slate leaves the Pi interface unchanged for that feature.
- Open `/slate` → Help → Diagnostics to see which features are active and why others are not available.
- Run `/reload` to try again after a failure.

## License

[MIT](LICENSE) © [Gagan Devagiri](https://github.com/GaganSD)
