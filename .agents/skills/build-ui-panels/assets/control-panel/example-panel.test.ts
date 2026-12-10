// Behaviour tests every control panel should keep. Copy next to your panel and adapt the rows.
// Run with: node --test --experimental-strip-types <this file>
import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, type KeybindingsConfig } from "@earendil-works/pi-tui";
import { ExamplePanel, type Row } from "./example-panel.ts";
import { valueSetting } from "./panel.ts";
import { ExamplePicker, type Choice } from "./example-picker.ts";

// Plain-text theme: these tests check layout and behaviour, not colour.
const th = { fg: (_: string, text: string) => text, bold: (text: string) => text, style: (text: string) => text } as unknown as Theme;
const DOWN = "\x1b[B", RIGHT = "\x1b[C", ESC = "\x1b", ENTER = "\r", TAB = "\t";

const bindings = (user: KeybindingsConfig = {}) => new KeybindingsManager(TUI_KEYBINDINGS, user);

function fixture(keys = bindings()) {
  const state = { width: 20, writes: 0, closed: 0 };
  const rows: Row[] = [
    { label: "Keys", detail: "Assign keys.", page: true, open: () => {}, footnote: "alias: /example-keys" },
    { section: "Layout", label: "Width", detail: "Sidebar width.",
      setting: valueSetting("Width", "Sidebar width.", [[20, "Default"], [30, "Wide"]] as const, () => state.width,
        (value, preview) => { state.width = value; if (!preview) state.writes++; return true; },
        { parse: text => /^\d+$/.test(text) ? { value: Number(text) } : undefined, format: String, unit: "%", initial: "25", error: "Enter a number." }) },
    { section: "Help", label: "Report a bug", detail: "Open the tracker.", open: () => {} },
  ];
  const panel = new ExamplePanel("Example settings", rows, { terminal: { rows: 30 } as never, requestRender() {} }, () => th, keys, () => state.closed++);
  const text = () => stripVTControlCharacters(panel.render(88).join("\n"));
  const send = (...keys: string[]) => keys.forEach(key => panel.handleInput(key));
  return { panel, state, text, send };
}

test("footer hints keep their columns between list and edit focus", () => {
  const f = fixture();
  const columns = (line: string) => ["Enter", "←", "→", "Esc"].map(key => line.indexOf(key));
  const before = f.text().split("\n").at(-3)!;
  f.send(DOWN, RIGHT);
  const after = f.text().split("\n").at(-3)!;
  assert.match(after, /Choose\s+Enter\s+Save/);
  assert.deepEqual(columns(after), columns(before));
});

test("moving previews without saving, Enter saves, Esc restores", () => {
  const f = fixture();
  f.send(DOWN, RIGHT, DOWN);
  assert.equal(f.state.width, 30); assert.equal(f.state.writes, 0);
  f.send(ESC);
  assert.equal(f.state.width, 20);
  f.send(RIGHT, DOWN, ENTER);
  assert.equal(f.state.width, 30); assert.equal(f.state.writes, 1);
});

test("the Custom field is always visible and Up/Down can leave it", () => {
  const f = fixture();
  f.send(DOWN);
  assert.match(f.text(), /Custom\s+\[ 25\s*\]%/);
  f.send(RIGHT, DOWN, DOWN, DOWN, ENTER); // Custom → wraps to Default
  assert.equal(f.state.width, 20);
});

test("close settles once, however it happens", () => {
  const f = fixture();
  f.send(ESC); f.panel.dispose();
  assert.equal(f.state.closed, 1);
});

test("remapped arrows move Open and Back to Tab and Shift+Tab", () => {
  const f = fixture(bindings({ "tui.select.up": "left", "tui.select.down": "right" }));
  f.send(RIGHT, TAB); // right moves to Width, Tab opens it
  assert.match(f.text(), /Choose[\s\S]*Shift\+Tab\s+Back\s+Tab\s+Edit/);
});

// ── Picker (list + preview) ─────────────────────────────────────────────────

function picker(keys = bindings()) {
  const items = [{ id: "/a", label: "alpha", description: "First item.", body: Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n") },
    { id: "/b", label: "beta", description: "Second item.", body: "beta body" }];
  const result: { choice?: Choice; calls: number } = { calls: 0 };
  const p = new ExamplePicker(items, { terminal: { rows: 30 } as never, requestRender() {} }, () => th, keys, choice => { result.choice = choice; result.calls++; });
  return { p, result, text: () => stripVTControlCharacters(p.render(96).join("\n")), send: (...k: string[]) => k.forEach(key => p.handleInput(key)) };
}

test("picker footer keeps its columns when the preview takes focus", () => {
  const f = picker();
  const footer = () => f.text().split("\n").at(-3)!;
  const columns = (line: string) => ["Enter", "←", "→", " o ", " c ", "Esc"].map(key => line.indexOf(key));
  const before = footer();
  f.send(RIGHT);
  assert.match(f.text(), /1–\d+ \/ 40 ↓/);
  assert.deepEqual(columns(footer()), columns(before));
});

test("picker letters search in the list and act in the preview", () => {
  const f = picker();
  f.send("o");
  assert.equal(f.result.calls, 0);
  f.send("\x7f", RIGHT, "c");
  assert.equal(f.result.choice?.action, "copy");
});

test("picker never uses the item when cancel is remapped to Enter", () => {
  const f = picker(bindings({ "tui.select.cancel": "enter", "tui.select.confirm": "ctrl+y" }));
  f.send(RIGHT, ENTER);
  assert.equal(f.result.choice, undefined);
  assert.equal(f.result.calls, 1);
});
