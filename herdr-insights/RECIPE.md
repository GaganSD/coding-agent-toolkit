# Insights

A native Herdr dashboard for token usage across Pi, Codex, Claude Code, OpenCode,
and Antigravity. It reads existing local session data, shows model rankings and
activity, and opens in its own tab from the command palette, with an optional
second palette entry that opens it in a floating window. The installer's
optional `--toolbar` flag adds an Insights button beside the native tabs that
focuses the current space's existing Insights tab or opens one. One mod provides
both the button and the dashboard; no built-in Herdr code, terminals, or key
bindings are changed by the installer.

![Insights](preview.png)

Installing this existing build? Follow [INSTALL.md](INSTALL.md) and the user's
Herdr `AGENTS.md`. This recipe is a rebuild brief; its **Done when** checks apply
to building/releasing, not routine installation. Installation does not launch
smoke-test windows or open a dashboard tab unless requested. Default installation
leaves layouts and keys untouched; `--toolbar` selects a personal layout with the
button in the existing toolbar row. The shipped `keys.json` is a suggestion for
the person or their agent to merge into their own keys following Herdr's
`AGENTS.md`, asking before replacing a key already in use.

**What you see:** A vertically scrollable dashboard centered at a maximum width
of 1180px. Use Herdr theme colors, 1px borders, 8px card corners, 6px control
corners, no decorative shadows, and 4/8/12/16/24px spacing. Page padding is 12px
below 620px, 16px below 900px, and 24px otherwise. Support light and dark themes.

When the optional toolbar integration is enabled, the `insights` mod's toolbar
mode draws the **Insights** button beside the native tabs. Match Herdr's panel controls: 26px height, 8px horizontal padding, 5px
icon/text gap, 6px corners, 12px type, 14px theme-tinted chart icon, chrome
background, muted text, and native hover colors. Its root matches the tab bar's
chrome background and 1px bottom border. Stop mouse-down propagation on the
button so it does not drag the window. Toolbar mode starts no Node helper, scans,
tasks, timers, or editors. Every click shows the current space's existing
Insights tab (the tab whose pane runs `insights` in dashboard mode) instead of
stacking duplicates. Focus its pane with `pane.focus`; if a different pane in
that tab is zoomed, unzoom it first so the dashboard is visible. Call `tab.new`
with `{name: "Insights", mod: "insights"}` only when that space has none. No
floating window, polling, file access, or helper process starts from toolbar
mode.

Dashboard, top to bottom:
- An Insights header with last-update status, Refresh, and Settings.
- Five all-time metrics: tokens, peak-day tokens, longest task, longest streak,
  and current streak. Use 22px values and small uppercase labels; unknown duration
  is a dash. The strip wraps from five columns to three or two on smaller views.
- Token usage: a 53-week, seven-row local-calendar heatmap with month/weekday
  labels and Daily / Weekly / Cumulative controls. Cells are 12–20px squares
  fitted to available width, with 2px gaps; when even 12px cells cannot fit, the
  grid overflows and stays aligned to the newest weeks. Future days are dimmed.
  Clicking a day updates the detail card.
- Side-by-side all-time and selected-day details: input, output, cache-hit rate,
  and top model. Default the selected day to today.
- Model usage: Week / Month / Year / All controls, a year stepper for Year,
  Provider and Model menus, and Clear filters when a filter is active.
- Top models: a 26-week stacked token chart with date labels, a token axis, and
  a categorical legend. Keep seven model series and fold the rest into Other.
- Model Usage: the top ten models with provider attribution, compact token totals,
  and change versus the previous calendar period. Two columns of five that wrap to
  one when the pane cannot hold both; use a 300px flex basis, growth, and zero
  minimum width so a column can shrink inside narrow splits. Show a known model
  logo, else a provider logo, else an initial. Up/down arrows and theme
  success/destructive colors distinguish trends; handle New and no-comparison
  states. Rows do not expand.

Settings replaces the dashboard content. It contains palette (blue/green/purple),
week start, include-cache, refresh interval, per-source toggles and root editors,
a full JSON editor, and scan status/warnings. No profile/avatar controls. When
opened as a window, the dashboard offers a **Close** control and Esc closes the
window; the header area stays draggable while controls, inputs, the editor and
scroll areas stop drag-starting presses. Window size comes from `mod.json`
(1000x720), and the existing `on_size_change` responsive layout still applies.

**How it behaves:** Refresh incrementally on opening, on the configured
30–3600 second interval (default 60), and when local transcript roots change
(debounced into one extra refresh); pause timers, watch debounces and automatic
scan continuations while the window is hidden, then refresh once when it becomes
visible again; prevent overlapping scans. Never watch Insights' own data
directory. No-op scans do not rewrite the store. Filters scope only the model chart and leaderboard, not lifetime
metrics or heatmap. Menus cap choices at 250 while retaining selected values.
Week, month, and current-year periods are calendar-to-date; past years are full.
Compare with the same calendar portion of the previous period, clamping month
ends. All has no comparison. The chart always spans 26 weeks ending at the selected
period's end.

Weekly heatmap mode repeats each week's total on every day in that week;
cumulative mode includes all preceding history. A streak ending yesterday still
counts as current. Show explicit loading, empty, and error states, never demo rows
or invented zeros after failures. Settings saves validate before applying; simple
controls preserve custom mappings. Changing source configuration invalidates the
scan cache; palette/cache/week-start/refresh changes preserve collected history.

**Built from:** Put this distribution in `herdr-insights/`, with `RECIPE.md`,
`README.md`, `INSTALL.md`, `preview.png`, `mods/insights/`, and an optional
`keys.json` beside the mod. Keep developer tests, fixtures, and release-check
tooling outside this distribution folder. Do not include a `layouts/` folder.
The recipe heading and `mod.json` title are **Insights**; the native mod ID is
`insights`.

`mods/insights/mod.json` contains `place: "none"`, `title: "Insights"`,
`focusable: true`, a window overlay
`{"kind":"window","key":"insights","keep":false,"width":1000,"height":720}`, and
two palette entries: the default tab workflow
`{"title":"Insights","command":"tab.new","args":{"name":"Insights","mod":"insights"},"words":"usage tokens cost"}`
and the opt-in window workflow
`{"title":"Insights in a window","command":"mod.open","args":{"name":"insights"},"words":"usage tokens cost window"}`.
`tab.new` opens an Insights tab; the window overlay's `key` remembers its
position, while `keep: false` leaves it closed on the next Herdr start until
opened again. `mod.open` toggles that overlay, so the second palette entry opens
or toggles the 1000x720 window. Both are app commands, so no dashboard copy needs
to be visible to open Insights. `keys.json` uses Herdr's mod sharing convention
to suggest one global key binding (`ctrl-shift-i` to the same `tab.new` action).
The installer never writes the person's `keys.json`; the person or their agent
merges the suggestion there following Herdr `AGENTS.md`, asking before replacing
a key already in use.
`main.js` default-exports one native View using gpui-base flex builders, `theme()`,
`run()`, and `nextCommand()`. Read Herdr's `props()?.mode`: `"toolbar"` renders
only the button and its click handler; every other value renders the dashboard
and runs its collectors. `props()?.overlay` switches the view to window mode,
where it stops drag-starting presses on controls/scroll areas, adds **Close**
(`closeOverlay(props().overlay)`), and closes on Esc. The `focusable` copy takes
keyboard focus on the `"focus"` command from `nextCommand()` and wires root
`on_key_down`: `w`/`m`/`y`/`a` switch Week/Month/Year/All, `[`/`]` step the year,
`r` refreshes, `s` opens Settings, and Esc closes the window. Ignore these keys
while an input or editor has focus. The button's chart icon ships in the same
tree. Lists that can grow with data — leaderboard rows, provider/model/project
filter breakdown options, and scan-status source rows in Settings — render with
`v_virtual_list` from gpui-base in a definite-height capped viewport; short fixed
lists stay eager.

`scripts/toolbar.mjs` integrates through layout composition, not source patching,
and only runs when installation is given `--toolbar`. Without it the installer
must not read or stat anything under `layouts/`, even a symlinked dotfiles
folder, and leaves any `toolbar-install.json` untouched while mentioning it in
output (reading only that record). With `--toolbar`, a stale record whose owned
layout file is missing is replaced by a fresh clone without deleting any layout
or click state.
Use `layout.clone {name: current, as: current + "-insights"}` to preserve Herdr's
appearance/click state. Before cloning, reject symlinked source state or `.state`
parents; choose a numeric suffix if either the destination layout or its state
already exists. Never overwrite another layout's state, including leftover state
from uninstall. Do not edit or remove Herdr-managed click state. In the personal clone only, turn the existing `tabs`
block into a nonresizable row, keeping its ID, height, paint, and window-drag
attributes. Its children are a weight-1 block with the original `content`
(including its props; any mod, so a personal clone of `tabs` works) and a 104px
block whose content is `{mod: "insights", props: {mode: "toolbar"}}`. Put the
button last on macOS and first elsewhere, where the tab bar ends with its own
minimize/maximize/close and those must stay last.
Do not copy or modify the shipped `tabs` mod. Refuse unsupported/ambiguous layouts.
Record the personal layout's name, source, and hash in `toolbar-install.json`.
Reinstall must not rewrite this layout or switch the user's selected layout.
Uninstall validates the original layout and confirms it actually became selected
before deleting an active, unchanged owned clone. Locally edited clones, missing
originals, or unsuccessful switching block removal before deleting any files.
Uninstall with no toolbar record does not touch layouts; a stale record whose
owned toolbar layout file is missing is cleared without deleting layouts or
click state, while removing an owned toolbar still refuses symlinked layouts.
`main.js` default-exports a gpui-kit `View`; use gpui-base flex/controls, `theme()`
semantic colors, `on_size_change`, and fresh callback contexts. Do not retain `cx`.
Cancel tasks/timers/watches and release native editor/input state on close. Use native
animations, never redraw timers. No DOM, web view, shell interpolation, or network.
`ui.js` centralizes surfaces, typography, spacing, and controls; bundle provider/model
SVGs in `logos/`. Some logos carry brand colors, so do not assume they are
monochrome or theme-tintable. Pure `analytics.js` runs in Node and prepares totals,
facets, chart buckets, heatmap, and leaderboard comparisons.

The UI invokes a local Node `presenter.mjs` through Herdr `exec` with separate
argv values. `snapshot` collects then presents; `configure` validates and saves;
`prepare` reads existing metadata and re-derives without scanning or writing.
Keep raw rows and analytics work in Node, not QuickJS rendering. Return a versioned
`insights-presentation` payload with options, compact snapshot metadata, dashboard,
and error. Coalesce filter requests and reject stale results. Send diagnostics to
stderr and surface nonzero exits. Settings controls are initialized lazily.

Remote machines: `remote.mjs` (no imports, loaded by QuickJS) builds fixed
`sh -lc` scripts whose values arrive only as positional arguments, run with
`exec(..., { on: machine })`. A probe finds Node 22.15+; when
`~/.cache/herdr-insights/<hash>/.complete` is missing, a gzip+base64 bundle of
`collector.mjs`, `indexer.mjs`, `remote-entry.mjs`, `remote.mjs`, and `core/*.mjs` (built by
`presenter.mjs bundle`, content-hashed, one argument under 120,000 chars) is
verified and renamed into place. `remote-entry.mjs rows` then runs the collector
there under `nice`/`ionice`. The local presenter resolves the dashboard timezone.
`main.js` passes it as a validated `TZ` argument, and the remote worker keeps
an incremental store per timezone under `~/.cache/herdr-insights/store/`.
`main.js` saves the aggregated rows and sync state under
`machines/<timezone-key>/<stem>.{rows,state}.json`. The presenter loads files for
its current timezone through `core/machines.mjs`. `merge.mjs` tags rows with
the machine and scopes session ids per machine. `remote.json` lists machines the
user turned off. The machine filter scopes every section, lifetime included.

`collector.mjs` and `core/{config,adapters,antigravity,scan,store,util}.mjs` implement collection.
Default roots are `~/.pi/agent/sessions`, `~/.codex/sessions`,
`~/.codex/archived_sessions`, `~/.claude/projects`, `~/.local/share/opencode`,
`~/.gemini/antigravity-cli/conversations`, and `~/.gemini/antigravity-cli/brain`.
Read JSONL/zstd transcripts and OpenCode/Antigravity SQLite in read-only mode.
For Antigravity, prefer generation metadata over compact transcript exports for
one conversation; decoding and accounting notes live in `core/antigravity.mjs`.
The metadata-only
store is `<HERDR_APP_HOME>/data/insights/insights.json`; never save prompt/response
text. Use source-tagged status/warnings for missing, disabled, empty, and failed
sources. Preserve historical rows from removed files until explicit rebuild.

Custom sources use a declarative `mapping`: required `session`, `timestamp`, and
`usage`; optional `messageId`, `project`, `model`, `provider`, `role`, `roles`,
`include`, `taskDurationMs`, and `harness`. Field specs are dot paths,
`{path, default?}`, or `{literal}`. `usage` accepts input, output, cacheRead,
cacheWrite, and reasoning field specs. `roles` filters the mapped role; `include`
is a list of `{path, equals}` or `{path, exists}` conditions. Reject unknown keys
and executable mappings. `core/config.mjs` defines and validates the full schema.

Provide dependency-free Node install/uninstall scripts. The installer requires
Node >=22.15 and validates it before writing anything; the uninstaller intentionally
has no Node gate so it remains usable on older runtimes. Install only the `insights`
mod tree (plus ownership files under `data/insights/`) and generate the dashboard's
`runtime.json` with the absolute installer Node path; the UI uses that path, falling
back to `node` on PATH only for manual copies. Never write or modify the person's
`keys.json`; the shipped `keys.json` is a suggestion only. Track ownership/hashes
in `install-manifest.json`. Preflight every target before writing. Refuse symlinks
and unowned collisions; refuse edited owned files unless explicitly forced.
Preserve usage data, existing keys, and unrelated files. Check a buffered copy of
the mod with `herdr-app check` in a temporary app home before replacing live
files; clean up on success or failure. Revalidate targets after checking to
preserve edits made during validation. Serialize install/uninstall with an
exclusive `.insights-install.lock` directory for the full operation, and never
steal a lock automatically. With
`--toolbar`, recheck clone destinations and source state just before cloning, and
recheck the active layout and clone hash before deleting on uninstall. Keep Herdr
running for toolbar installation/removal; never start a second instance.

**Watch out:** Canonical total is input + output + cacheRead + cacheWrite;
input is uncached, output already includes reasoning. Never add reasoning twice.
Reconcile cumulative Codex counters and alternate record formats; deduplicate fork
copies and Claude streamed duplicates. Count Pi's reported usage carriers once,
including tool-result, standalone usage, compaction, and branch-summary events.
Task duration uses exact boundaries or conservative capped spans, never idle session
lifetime. Use local dates, not UTC days. Append-only incremental caches may require
explicit rebuild after same-size rewrites. Use ownership-checked store locks;
never steal live/unknown owners' locks based on age or evict empty/foreign locks
automatically. Preserve corrupt stores with a backup before rebuilding; read-only
prepare must not repair or create stores. Foreground slices are bounded and
auto-continue; a managed local worker may finish a giant non-seekable zstd archive.
There is no arbitrary compressed-offset resume: crash recovery replays the
unfinished archive and uncheckpointed batch, keeping completed commits. Live
progress is a metadata-only overlay gated by the matching live claim and writer
lock; rows, config, and accounting stay committed. `savedAt`/`lastScanAt` is not
`lastCompletedScanAt`. Require Node >=22.15; do not change Herdr's exec timeout.

Never modify shipped layouts/mods, keys, source transcripts, or existing usage
data. Write only the owned mod tree, manifest, and the optional owned personal
layout clone. Preserve collisions and local edits. Do not copy an absolute
runtime path from another machine.

**Done when:** For a new build or release (not an installation), package tests
and checks pass, including single-mod distribution, PNG preview, recipe structure,
no layouts, token accounting, deduplication, configuration validation, incremental
recovery, and safe installation/uninstallation.
Run `herdr-app check` on the installed mod. Confirm default installation leaves
layouts and existing keys untouched, the default palette entry opens Insights in
a tab, the second palette entry opens the opt-in window without reopening it on
the next Herdr start, and the shipped `keys.json` remains a documented manual
merge suggestion. With `--toolbar`, inspect a real screenshot: Insights must be
in the same row as the native tabs with matching button styling, no extra strip
or floating window, and clicking it focuses the current space's dashboard or
opens one when the space has none, without creating duplicate tabs. Verify the
window close control and Esc, focusable keyboard shortcuts while not editing,
and virtual lists with long leaderboard/filter/settings-source data. Confirm
built-in code/layouts are unchanged and reinstall does not duplicate the toolbar. Also run populated-render and asynchronous
native smoke checks in temporary app homes. Inspect a native screenshot and status
for render errors. Verify actual filters, heatmap modes, source settings, refresh,
and empty/error states. Reinstall without changing source transcripts, existing
layouts, keys, local edits, or `insights.json`. Keep the GitHub repo public and add topic `herdr-mod` for Community discovery after merging to the
default branch; allow up to an hour for indexing and at least 24 hours for picture
screening.
