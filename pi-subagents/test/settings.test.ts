import test from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { parseCommand } from "../src/inspect.ts";
import { loadSubagentSettings, saveGlobalSetting, type SettingKey, type SettingsState } from "../src/settings.ts";
import { SubagentSettingsPanel, buildSettingsRows } from "../src/ui/settings-panel.ts";
import { temp } from "./helpers.ts";

const th = { fg: (_: string, text: string) => text, bold: (text: string) => text, style: (text: string) => text } as unknown as Theme;
const DOWN = "\x1b[B", UP = "\x1b[A", RIGHT = "\x1b[C", ESC = "\x1b", ENTER = "\r", BACKSPACE = "\x7f";

function panelFor(state: SettingsState, agentDir: string) {
  const closed = { count: 0 };
  const panel = new SubagentSettingsPanel("Subagents settings", buildSettingsRows(state, agentDir),
    { terminal: { rows: 30 } as never, requestRender() {} }, () => th, new KeybindingsManager(TUI_KEYBINDINGS), () => closed.count++);
  const text = () => stripVTControlCharacters(panel.render(88).join("\n"));
  const send = (...keys: string[]) => keys.forEach(key => panel.handleInput(key));
  return { panel, closed, text, send };
}

test("settings command parses only as its own subcommand", () => {
  assert.deepEqual(parseCommand("settings"), { action: "settings" });
  assert.deepEqual(parseCommand("  settings  "), { action: "settings" });
  assert.throws(() => parseCommand("settings now"), /Usage: \/subagents settings/);
});

test("global settings write follows symlinks, keeps mode and preserves every key", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), dot = path.join(root, "dotfiles");
  await mkdir(agent, { recursive: true }); await mkdir(dot, { recursive: true });
  const real = path.join(dot, "settings.json"), link = path.join(agent, "settings.json");
  await writeFile(real, JSON.stringify({ theme: "dark", future: { keep: true }, minimalSubagents: { historyLimit: 7, maxRuns: 12 } }, null, 2));
  await chmod(real, 0o640);
  await symlink(real, link);
  saveGlobalSetting(agent, "maxConcurrent", 2);
  assert.equal((await lstat(link)).isSymbolicLink(), true, "the symlink is kept");
  assert.equal((await stat(real)).mode & 0o777, 0o640, "the target mode is kept");
  assert.deepEqual(JSON.parse(await readFile(real, "utf8")), { theme: "dark", future: { keep: true }, minimalSubagents: { historyLimit: 7, maxRuns: 12, maxConcurrent: 2 } });
  const changed = JSON.parse(await readFile(real, "utf8")) as any;
  changed.minimalSubagents.timeoutMs = 600000; // another writer changes the file between saves
  await writeFile(real, JSON.stringify(changed, null, 2));
  saveGlobalSetting(agent, "maxRuns", 64);
  const second = JSON.parse(await readFile(real, "utf8")) as any;
  assert.equal(second.minimalSubagents.timeoutMs, 600000, "save re-reads just before writing");
  assert.equal(second.minimalSubagents.maxRuns, 64);
  assert.equal(second.minimalSubagents.historyLimit, 7);
  assert.deepEqual(second.future, { keep: true });
  assert.deepEqual(await readdir(dot), ["settings.json"], "no temp file is left behind");
});

test("invalid JSON refuses to write and the panel shows the error", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), file = path.join(agent, "settings.json");
  await mkdir(agent, { recursive: true }); await writeFile(file, "{ broken");
  assert.throws(() => saveGlobalSetting(agent, "maxConcurrent", 2), /not valid JSON/);
  assert.equal(await readFile(file, "utf8"), "{ broken");
  const state: SettingsState = { values: { ...DEFAULT_CONFIG }, overrides: new Set<SettingKey>() };
  const f = panelFor(state, agent);
  f.send(RIGHT, UP, ENTER); // Concurrent sub-agents: 4 -> 2
  assert.match(f.text(), /not valid JSON/);
  assert.equal(await readFile(file, "utf8"), "{ broken");
  f.send(ESC); // restore preview
  assert.equal(state.values.maxConcurrent, DEFAULT_CONFIG.maxConcurrent);
  assert.equal(await readFile(file, "utf8"), "{ broken");
  f.panel.dispose(); f.panel.dispose();
  assert.equal(f.closed.count, 1);
});

test("panel previews, saves once, keeps footer columns and accepts custom minutes", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), file = path.join(agent, "settings.json");
  await mkdir(agent, { recursive: true });
  await writeFile(file, JSON.stringify({ keep: true, minimalSubagents: { maxConcurrent: 2, historyLimit: 5 } }, null, 2));
  const state = loadSubagentSettings(root, agent, false);
  const f = panelFor(state, agent);
  const columns = (line: string) => ["Enter", "←", "→", "Esc"].map(key => line.indexOf(key));
  const before = f.text().split("\n").at(-3)!;
  f.send(DOWN, RIGHT);
  const after = f.text().split("\n").at(-3)!;
  assert.match(after, /Choose\s+Enter\s+Save/);
  assert.deepEqual(columns(after), columns(before));
  // Launches per session: 32 -> 64 is preview only; Esc restores and writes nothing.
  f.send(DOWN);
  assert.equal(state.values.maxRuns, 64);
  assert.equal(JSON.parse(await readFile(file, "utf8")).minimalSubagents.maxRuns, undefined);
  f.send(ESC);
  assert.equal(state.values.maxRuns, 32);
  // Run time limit: custom 45 minutes.
  f.send(DOWN, RIGHT, DOWN, DOWN, BACKSPACE, BACKSPACE, "4", "5", ENTER);
  assert.equal(state.values.timeoutMs, 45 * 60000);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(saved, { keep: true, minimalSubagents: { maxConcurrent: 2, historyLimit: 5, timeoutMs: 45 * 60000 } });
  assert.equal(f.closed.count, 0);
  f.send(ESC); // close
  assert.equal(f.closed.count, 1);
});

test("project overrides are named on their row and the panel edits global values", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), cwd = path.join(root, "project");
  await mkdir(agent, { recursive: true }); await mkdir(path.join(cwd, ".pi"), { recursive: true });
  await writeFile(path.join(agent, "settings.json"), JSON.stringify({ minimalSubagents: { maxConcurrent: 2 } }));
  await writeFile(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ minimalSubagents: { maxConcurrent: 1, timeoutMs: 900000 } }));
  const state = loadSubagentSettings(cwd, agent, true);
  assert.deepEqual([...state.overrides].sort(), ["maxConcurrent", "timeoutMs"]);
  assert.equal(state.values.maxConcurrent, 2);
  const f = panelFor(state, agent);
  assert.match(f.text(), /Project/);
  assert.match(f.text(), /settings override this value/);
  f.send(DOWN);
  assert.doesNotMatch(f.text(), /settings override this value/);
  f.send(DOWN);
  assert.match(f.text(), /settings override this value/);
});
