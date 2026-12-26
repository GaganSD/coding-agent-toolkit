import test from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionToolContext, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import register from "../index.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { parseCommand } from "../src/inspect.ts";
import { RunManager } from "../src/runs.ts";
import type { Config } from "../src/types.ts";
import { loadSubagentSettings, saveGlobalSetting, type SettingKey, type SettingsState } from "../src/settings.ts";
import { SubagentSettingsPanel, buildSettingsRows } from "../src/ui/settings-panel.ts";
import { temp } from "./helpers.ts";

const th = { fg: (_: string, text: string) => text, bold: (text: string) => text, style: (text: string) => text } as unknown as Theme;
const dimTh = { fg: (color: string, text: string) => color === "dim" ? `\x1b[2m${text}\x1b[22m` : text, bold: (text: string) => text, style: (text: string) => text } as unknown as Theme;
const DOWN = "\x1b[B", UP = "\x1b[A", RIGHT = "\x1b[C", LEFT = "\x1b[D", ESC = "\x1b", ENTER = "\r", BACKSPACE = "\x7f";

function panelFor(state: SettingsState, agentDir: string, terminalRows = 30,
  keys = new KeybindingsManager(TUI_KEYBINDINGS), theme: Theme = th) {
  const closed = { count: 0 };
  const panel = new SubagentSettingsPanel("Subagents settings", buildSettingsRows(state, agentDir),
    { terminal: { rows: terminalRows } as never, requestRender() {} }, () => theme, keys, () => closed.count++);
  const text = (width = 88) => stripVTControlCharacters(panel.render(width).join("\n"));
  const footer = () => panel.render(88).join("\n").split("\n").at(-3)!;
  const send = (...keys: string[]) => keys.forEach(key => panel.handleInput(key));
  return { panel, closed, text, footer, send };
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

test("short details pane keeps the selected option and wrapped errors visible", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), cwd = path.join(root, "project"), file = path.join(agent, "settings.json");
  await mkdir(agent, { recursive: true }); await mkdir(path.join(cwd, ".pi"), { recursive: true });
  await writeFile(file, JSON.stringify({ minimalSubagents: { timeoutMs: 1800000 } }));
  await writeFile(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ minimalSubagents: { timeoutMs: 900000 } }));
  const state = loadSubagentSettings(cwd, agent, true);
  const f = panelFor(state, agent, 20);
  await writeFile(file, "{ broken");
  const flat = (width: number) => f.text(width).replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
  f.send(DOWN, DOWN, RIGHT, DOWN, ENTER); // Run time limit: 30 -> 60, save fails
  assert.match(flat(40), /60 min/);
  assert.match(flat(40), /settings\.json is not valid JSON; nothing was written\./);
  f.send(ESC, RIGHT, DOWN, DOWN, BACKSPACE, BACKSPACE, "9", "9", "9", ENTER); // Custom validation error
  const custom = flat(32);
  assert.match(custom, /Custom/);
  assert.match(custom, /Enter 1 second to 360 minutes\./);
});

test("left arrow edits the Custom input and Esc still cancels", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), file = path.join(agent, "settings.json");
  await mkdir(agent, { recursive: true }); await writeFile(file, "{}");
  const state = loadSubagentSettings(root, agent, false);
  const f = panelFor(state, agent);
  f.send(DOWN, DOWN, RIGHT, DOWN, DOWN); // Custom timeout input starts at "30"
  f.send(LEFT, BACKSPACE, "4", ENTER);
  assert.equal(state.values.timeoutMs, 40 * 60000);
  assert.equal(JSON.parse(await readFile(file, "utf8")).minimalSubagents.timeoutMs, 40 * 60000);
  f.send(RIGHT, LEFT, ESC); // cancel edit, not panel
  assert.equal(f.closed.count, 0);
  assert.equal(state.values.timeoutMs, 40 * 60000);
  assert.match(f.text(), /Enter\s+Change/);
});

test("dangling symlink chains resolve to the final target and loops fail", async t => {
  const root = await temp(t), agent = path.join(root, "agent");
  await mkdir(agent, { recursive: true });
  const first = path.join(agent, "settings.json"), mid = path.join(agent, "mid.json"), real = path.join(agent, "real.json");
  await symlink("mid.json", first); await symlink("real.json", mid);
  saveGlobalSetting(agent, "maxConcurrent", 3);
  assert.equal((await lstat(first)).isSymbolicLink(), true);
  assert.equal((await lstat(mid)).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(await readFile(real, "utf8")), { minimalSubagents: { maxConcurrent: 3 } });
  const loop = path.join(root, "loop");
  await mkdir(loop);
  await symlink("b.json", path.join(loop, "settings.json")); await symlink("settings.json", path.join(loop, "b.json"));
  assert.throws(() => saveGlobalSetting(loop, "maxConcurrent", 2), /loop|too deep/);
  assert.equal((await lstat(path.join(loop, "settings.json"))).isSymbolicLink(), true);
  assert.equal((await lstat(path.join(loop, "b.json"))).isSymbolicLink(), true);
});

test("timeout custom input accepts plain decimal numbers only", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), file = path.join(agent, "settings.json");
  await mkdir(agent, { recursive: true }); await writeFile(file, "{}");
  const state = loadSubagentSettings(root, agent, false);
  const f = panelFor(state, agent);
  f.send(DOWN, DOWN, RIGHT, DOWN, DOWN, BACKSPACE, BACKSPACE, "0", "x", "1", "0", ENTER);
  assert.equal(state.values.timeoutMs, DEFAULT_CONFIG.timeoutMs);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {});
  assert.match(f.text(), /Enter 1 second to 360 minutes\./);
  f.send(BACKSPACE, BACKSPACE, BACKSPACE, BACKSPACE, "1", ".", "5", ENTER);
  assert.equal(state.values.timeoutMs, 90000);
  assert.equal(JSON.parse(await readFile(file, "utf8")).minimalSubagents.timeoutMs, 90000);
});

test("settings edits stay pinned to the pre-edit config until reload", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), cwd = path.join(root, "repo");
  await mkdir(agent, { recursive: true }); await mkdir(cwd, { recursive: true });
  const settingsFile = path.join(agent, "settings.json");
  await writeFile(settingsFile, JSON.stringify({ minimalSubagents: { maxConcurrent: 1 } }));
  const before = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => { if (before === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = before; });
  let captured: Config | undefined;
  const originalList = RunManager.prototype.list;
  t.mock.method(RunManager.prototype, "list", function (this: RunManager) {
    captured = (this as unknown as { options: { config: Config } }).options.config;
    return originalList.call(this);
  });
  const makeExtension = () => {
    const tools: ToolDefinition[] = [], commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
    const hooks = new Map<string, () => Promise<void>>();
    register({
      registerTool: (tool: ToolDefinition) => tools.push(tool),
      registerCommand: (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => commands.set(name, command),
      on: (name: string, handler: () => Promise<void>) => { hooks.set(name, handler); return () => {}; },
      getThinkingLevel: () => "off", appendEntry() {}, sendMessage() {},
    } as unknown as ExtensionAPI);
    return { tool: tools[0]!, command: commands.get("subagents")!, hooks };
  };
  const ctx = {
    mode: "tui", hasUI: true, cwd, isProjectTrusted: () => false,
    sessionManager: SessionManager.inMemory(cwd),
    ui: {
      setWidget() {}, notify() {},
      custom: (factory: any) => new Promise<void>(resolve => {
        const panel = factory({ terminal: { rows: 30 }, requestRender() {} }, th, new KeybindingsManager(TUI_KEYBINDINGS), () => resolve());
        for (const key of [RIGHT, DOWN, ENTER, ESC]) panel.handleInput(key);
      }),
    },
  } as unknown as ExtensionToolContext;
  const runSettings = (extension: ReturnType<typeof makeExtension>) => extension.command.handler("settings", ctx as unknown as ExtensionCommandContext);
  const runStatus = async (extension: ReturnType<typeof makeExtension>) => {
    captured = undefined;
    await extension.tool.execute("call", { action: "status" }, undefined, undefined, ctx);
    return (captured as Config | undefined)?.maxConcurrent;
  };
  const first = makeExtension();
  await runSettings(first);
  assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).minimalSubagents.maxConcurrent, 2);
  assert.equal(await runStatus(first), 1, "first host after saving keeps the pre-edit config");
  await first.hooks.get("session_shutdown")!();
  assert.equal(await runStatus(first), 1, "a recreated host in the same extension instance stays pinned");
  await first.hooks.get("session_shutdown")!();
  const second = makeExtension();
  assert.equal(await runStatus(second), 2, "a new extension instance uses the saved config");
  await runSettings(second);
  assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).minimalSubagents.maxConcurrent, 4);
  await second.hooks.get("session_shutdown")!();
  assert.equal(await runStatus(second), 2, "a host created before the edit pins its config too");
  await second.hooks.get("session_shutdown")!();
  const third = makeExtension();
  assert.equal(await runStatus(third), 4, "a new extension instance reads the latest saved config");
  await third.hooks.get("session_shutdown")!();
});

test("search arrows move before Right opens and footer dims Back in the Custom input", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), file = path.join(agent, "settings.json");
  await mkdir(agent, { recursive: true }); await writeFile(file, "{}");
  const state = loadSubagentSettings(root, agent, false);
  const f = panelFor(state, agent, 30, new KeybindingsManager(TUI_KEYBINDINGS), dimTh);
  const footerText = () => stripVTControlCharacters(f.footer());
  const columns = (line: string) => ["Enter", "←", "→", "Esc"].map(key => line.indexOf(key));
  const listColumns = columns(footerText());
  f.send("t", "i", "m", "e", LEFT, RIGHT);
  assert.match(footerText(), /Enter\s+Change/);
  assert.doesNotMatch(footerText(), /Enter\s+Save/);
  f.send(RIGHT);
  assert.match(footerText(), /Enter\s+Save/);
  const presetFooter = f.footer();
  assert.doesNotMatch(presetFooter, /\x1b\[2mBack/);
  f.send(DOWN, DOWN);
  assert.match(f.footer(), /\x1b\[2mBack/);
  assert.deepEqual(columns(footerText()), listColumns);
});

test("space-only confirm activates the list and saves the Custom input", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), file = path.join(agent, "settings.json");
  await mkdir(agent, { recursive: true }); await writeFile(file, "{}");
  const state = loadSubagentSettings(root, agent, false);
  const keys = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": "space" });
  const f = panelFor(state, agent, 30, keys, dimTh);
  assert.match(f.footer(), /Space\s+Change/);
  assert.doesNotMatch(f.footer(), /\x1b\[2m(?:Space|Change)/);
  f.send(" ");
  assert.match(f.footer(), /Space\s+Save/);
  f.send(ESC, DOWN, DOWN, RIGHT, DOWN, DOWN, BACKSPACE, BACKSPACE, "4", "5");
  assert.doesNotMatch(f.footer(), /\x1b\[2mSave/);
  f.send(" ");
  assert.equal(state.values.timeoutMs, 45 * 60000);
  assert.equal(JSON.parse(await readFile(file, "utf8")).minimalSubagents.timeoutMs, 45 * 60000);
  const both = panelFor(state, agent, 30, new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": ["enter", "space"] }), dimTh);
  both.send(" ");
  assert.match(both.footer(), /Enter\s+Change/);
  both.send(ENTER);
  assert.match(both.footer(), /Enter\s+Save/);
});

test("saved custom value stays visible while editing previews a preset", async t => {
  const root = await temp(t), agent = path.join(root, "agent"), file = path.join(agent, "settings.json");
  await mkdir(agent, { recursive: true });
  await writeFile(file, JSON.stringify({ minimalSubagents: { timeoutMs: 90 * 60000 } }));
  const state = loadSubagentSettings(root, agent, false);
  const f = panelFor(state, agent);
  f.send(DOWN, DOWN, RIGHT, UP);
  assert.equal(state.values.timeoutMs, 60 * 60000);
  assert.match(f.text(), /Custom\s+\[\s*90\s*\]\s*min/);
  assert.doesNotMatch(f.text(), /Custom\s+\[\s*30\s*\]/);
  assert.match(f.text(), /saved/);
});
