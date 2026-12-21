# Install Insights

Requires **Node.js 22.15+** and a running Herdr. Never launch a second Herdr instance.
Follow Herdr's `AGENTS.md`; this guide does not override its review requirements.
Use this existing build, not `RECIPE.md` (rebuilding).

## Install

From the parent of `herdr-insights/`; no `npm install` needed:

```sh
npm run install:local --prefix herdr-insights
```

The installer checks `mods/insights` before copying it to the app home, which
defaults to `$HERDR_APP_HOME` or `~/.config/herdr-app`. By default it installs
only the mod and leaves layouts and `keys.json` untouched. It never writes or
replaces the person's key bindings. Open Insights from the command palette
(search **Insights**) to open a dashboard tab; **Insights in a window** opens
the optional floating window (it remembers its position but does not reopen on
the next Herdr start).

The shipped `keys.json` beside the mod is only a suggestion (`ctrl-shift-i`
opens or focuses an Insights tab). The person or their agent may
merge its sections and keys into their own `keys.json` following Herdr `AGENTS.md`
("Layouts and mods other people made", step 4), asking before replacing a key
already in use.

Reinstall updates owned files without rewriting layouts or keys. Existing
layouts, shipped tabs, existing keys, and usage data are preserved.

To also add the optional **Insights** button beside the tab bar (Herdr's `tabs`
or a personal clone), opt in with `--toolbar`. The button focuses the current
space's existing Insights tab, or opens one.

```sh
npm run install:local --prefix herdr-insights -- --toolbar
```

First toolbar install creates and selects a personal layout whose button sits
after the tab bar on macOS and before it on Windows and Linux so the bar's own
window buttons stay last. Reinstall keeps an existing toolbar clone. To move a
button placed by an older version: uninstall, select the layout you want the
button in, and install again with `--toolbar`.

By default the installer never reads or stats anything under `layouts/`, even
when it is a symlink to a dotfiles folder. An existing
`data/insights/toolbar-install.json` is mentioned but left untouched. With
`--toolbar`, a stale record whose toolbar layout file is missing is replaced
with a fresh toolbar clone; no user layouts or click state are deleted.
Uninstall leaves layouts alone when there is no toolbar record, and clears a
stale record without touching layouts; removing an unchanged owned toolbar
clone still refuses symlinked layout paths. Edited clones block removal and are
preserved. Uninstall leaves `keys.json` untouched.

Success requires one `herdr-app check passed` message **and exit code 0**.
Do not run native smoke tests or open the dashboard during installation. Open
the dashboard only if requested: use the command palette, click **Insights**
when the toolbar is installed, or add `-- --open` to open a tab.

## Errors

Stop and report; do not force overwrites or rebuild to bypass errors. Preserve
local edits and any failed layout clone. Remove the app home's
`.insights-install.lock` directory only after confirming no installer/uninstaller is running.

Long scans are expected. Foreground refreshes are bounded and auto-continue;
giant zstd archives may finish in one managed local Node worker. Do not raise
Herdr's exec timeout. Lock/claim files fail closed: never delete a live or
foreign owner by age. Remove stale lock, `lock.acquire-*`, or quarantine
leftovers only after proving no writer is running and rechecking first.

Node.js **22.15+** is required. A partial save updates `savedAt`/`lastScanAt`,
not `lastCompletedScanAt`.
