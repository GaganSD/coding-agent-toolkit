import { test } from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, type KeybindingsConfig } from "@earendil-works/pi-tui";
import { AutomodePanel, type AutomodePanelHost, type TuningKey } from "../src/ui/control-panel/automode-panel.js";
import { valueRows, valueSetting } from "../src/ui/control-panel/panel.js";
import { parseTuningValue, TUNING_FIELDS } from "../src/settings-editor.js";
import { DEFAULT_SETTINGS, type AutomodeSettings } from "../src/types.js";

const th = { fg: (_: string, text: string) => text, bold: (text: string) => text, style: (text: string) => text } as unknown as Theme;
const DOWN = "\x1b[B", UP = "\x1b[A", LEFT = "\x1b[D", RIGHT = "\x1b[C", ESC = "\x1b", ENTER = "\r", TAB = "\t", BACKSPACE = "\x7f";
const bindings = (user: KeybindingsConfig = {}) => new KeybindingsManager(TUI_KEYBINDINGS, user);
const plain = (text: string) => stripVTControlCharacters(text).replace(/\x1b_pi:[^\x07]*\x07/g, "");
const COLORS: Record<string, number> = { muted: 90, dim: 2, accent: 36, border: 35, error: 31, warning: 33, success: 32, text: 39 };
const colorTheme = {
	fg: (color: string, text: string) => `\x1b[${COLORS[color] ?? 39}m${text}\x1b[0m`,
	bold: (text: string) => text,
	style: (text: string, style?: { fg?: string }) => style?.fg ? `\x1b[${COLORS[style.fg] ?? 39}m${text}\x1b[0m` : text,
} as unknown as Theme;

function fixture(initial: Partial<AutomodeSettings> = {}, keys = bindings(), halted = false, shellCustomized = false, terminalRows = 30, theme: Theme = th) {
	const state = {
		settings: { ...DEFAULT_SETTINGS, unknownKey: "keep", ...initial } as AutomodeSettings,
		epoch: 5, writes: 0, closed: 0, halted, shellCustomized,
	};
	const host: AutomodePanelHost = {
		settings: () => state.settings,
		epoch: () => state.epoch,
		status: () => ({ state: state.halted ? "halted" : "off", haltReason: state.halted ? "drift \x1b[31m" : null,
			error: null, pendingManaged: 0, pendingApproval: 0, shellCustomized: state.shellCustomized }),
		toggle: async () => { state.settings = { ...state.settings, enabled: !state.settings.enabled }; state.epoch++; },
		rules: async () => {}, logs: async () => {}, models: async () => {},
		reverify: async () => { state.halted = false; state.epoch++; },
		saveTuning: async (key: TuningKey, value: number, epoch: number) => {
			if (epoch !== state.epoch) return false;
			state.settings = { ...state.settings, [key]: value };
			state.epoch++; state.writes++;
			return true;
		},
		resetTuning: async (epoch: number) => {
			if (epoch !== state.epoch) return false;
			const next = { ...state.settings } as Record<string, unknown>;
			for (const field of TUNING_FIELDS) next[field.key] = DEFAULT_SETTINGS[field.key];
			state.settings = next as unknown as AutomodeSettings;
			state.epoch++; state.writes++;
			return true;
		},
	};
	const panel = new AutomodePanel(host, { terminal: { rows: terminalRows } as never, requestRender() {} }, () => theme, keys, () => state.closed++);
	const text = () => stripVTControlCharacters(panel.render(88).join("\n"));
	const send = async (...items: string[]) => { for (const item of items) await panel.handleInput(item); };
	const search = async (query: string) => { await send(...query); };
	return { panel, state, text, send, search };
}

test("numeric settings reject invalid/range values and convert seconds/percent without drift", () => {
	for (const field of TUNING_FIELDS) {
		for (const value of ["", " ", "NaN", "Infinity", "1e999", "-1", "0", "0xff", "1;echo bad", "1000000000000000000000000000000000"]) {
			assert.equal(parseTuningValue(field, value), undefined, `${field.key}: ${value}`);
		}
		assert.equal(parseTuningValue(field, String(field.min / field.scale)), field.min);
		assert.equal(parseTuningValue(field, String(field.max / field.scale)), field.max);
	}
	assert.equal(parseTuningValue(TUNING_FIELDS[0]!, "60"), 60_000);
	assert.equal(parseTuningValue(TUNING_FIELDS[2]!, "67"), 0.67);
	assert.equal(parseTuningValue(TUNING_FIELDS[3]!, "0.25"), 250);
	assert.equal(parseTuningValue(TUNING_FIELDS[4]!, "1.5"), undefined);
});

test("panel shows page/action rows, tuning values and reset; halted selects Re-verify with escaped reason", async () => {
	let text = fixture({}, bindings(), false, true).text();
	for (const label of ["Turn On", "Rules", "Logs", "Decision Models", "Approval wait", "Maximum log entries"]) {
		assert.match(text, new RegExp(label));
	}
	assert.match(text, /Shell customization detected:/);
	assert.match(text, /bash is blocked while on\./);
	assert.doesNotMatch(text, /↗/);
	assert.doesNotMatch(text, /Re-verify configuration/);
	const halted = fixture({ enabled: true }, bindings(), true);
	text = halted.text();
	assert.match(text, /› Re-verify configuration/);
	assert.ok(text.indexOf("› Re-verify configuration") < text.indexOf("Turn Off"));
	assert.match(text, /drift/);
	assert.doesNotMatch(text, /\x1b\[31m/);
	await halted.search("reverify");
	assert.match(stripVTControlCharacters(halted.text()), /drift/);
	assert.doesNotMatch(halted.text(), /\x1b\[31m/);
});

test("footer hints keep their columns; preview never saves; Enter saves once and Esc restores", async () => {
	const f = fixture();
	await f.search("approval wait");
	assert.match(f.text().replace(/[│\s]+/g, " "), /An unanswered eligible action may run once if safe probability > 50%/);
	const columns = (line: string) => ["Enter", "←", "→", "Esc"].map((key) => line.indexOf(key));
	const before = f.text().split("\n").at(-3)!;
	await f.send(RIGHT);
	const after = f.text().split("\n").at(-3)!;
	assert.match(after, /Choose\s+Enter\s+Save/);
	assert.deepEqual(columns(after), columns(before));
	await f.send(DOWN, ESC); // 60s → 300s preview, then restore
	assert.equal(f.state.writes, 0);
	assert.equal(f.state.settings.approvalTimeoutMs, 60_000);
	await f.send(RIGHT, DOWN, ENTER);
	assert.equal(f.state.writes, 1);
	assert.equal(f.state.settings.approvalTimeoutMs, 300_000);
	assert.equal((f.state.settings as unknown as { unknownKey: string }).unknownKey, "keep");
});

test("Custom uses parseTuningValue limits and validates before saving", async () => {
	const current = { ...DEFAULT_SETTINGS, enabled: true, reviewSafeThreshold: 0.9, decisionModel: { provider: "p", model: "m" },
		disclosureConsent: "approved" as const, allowlist: [{ text: "git status" }] };
	const f = fixture(current);
	await f.search("model confidence");
	await f.send(RIGHT, DOWN, DOWN, ENTER); // 67 → 80 → 90 (preset), save once
	assert.equal(f.state.writes, 1);
	assert.equal(f.state.settings.reviewConfidenceThreshold, 0.9);
	await f.send(RIGHT, UP, UP, UP, UP); // 90% index 3 wraps up to Custom index 4
	assert.match(f.text(), /Custom/);
	await f.send(BACKSPACE, BACKSPACE, "4", "9", ENTER);
	assert.equal(f.state.writes, 1, "49% is below the 50% limit and rejected");
	assert.match(f.text(), /Enter 50–100%/);
	await f.send(ESC);
	await f.send(RIGHT, UP, UP, UP, UP, BACKSPACE, BACKSPACE, "7", "5", ENTER);
	assert.equal(f.state.writes, 2);
	assert.equal(f.state.settings.reviewConfidenceThreshold, 0.75);
	assert.equal(f.state.settings.enabled, true);
	assert.deepEqual(f.state.settings.decisionModel, { provider: "p", model: "m" });
});

test("Reset to defaults saves only the seven tunings and preserves other keys", async () => {
	const f = fixture({ enabled: true, approvalTimeoutMs: 600_000, reviewConfidenceThreshold: 0.9,
		decisionModel: { provider: "p", model: "m" }, disclosureConsent: "approved", allowlist: [{ text: "git status" }] });
	await f.search("reset");
	await f.send(ENTER);
	assert.equal(f.state.writes, 1);
	assert.equal(f.state.settings.approvalTimeoutMs, 60_000);
	assert.equal(f.state.settings.reviewConfidenceThreshold, 0.67);
	assert.equal(f.state.settings.enabled, true);
	assert.deepEqual(f.state.settings.decisionModel, { provider: "p", model: "m" });
	assert.equal(f.state.settings.disclosureConsent, "approved");
	assert.equal((f.state.settings as unknown as { unknownKey: string }).unknownKey, "keep");
});

test("stale epoch discards a tuning save; toggle and re-verify run their flows", async () => {
	const f = fixture();
	await f.search("approval wait");
	await f.send(RIGHT);
	f.state.epoch += 1;
	await f.send(ENTER);
	assert.equal(f.state.writes, 0);
	assert.equal(f.state.settings.approvalTimeoutMs, 60_000);
	const t = fixture();
	await t.send(ENTER);
	assert.equal(t.state.settings.enabled, true);
	const h = fixture({}, bindings(), true);
	await h.search("reverify");
	await h.send(ENTER);
	assert.equal(h.state.halted, false);
});

test("remapped arrows move Open and Back to Tab and Shift+Tab; close settles once", async () => {
	const f = fixture({}, bindings({ "tui.select.up": "left", "tui.select.down": "right" }));
	await f.search("approval wait");
	await f.send(TAB);
	assert.match(f.text(), /Choose[\s\S]*Shift\+Tab\s+Back\s+Tab\s+Edit/);
	await f.send(ESC, ESC);
	f.panel.dispose();
	assert.equal(f.state.closed, 1);
});

test("stacked editing keeps the selected option and error visible at 67x24", async () => {
	for (const [query, range, presets, downs] of [
		["approval wait", "Enter 5–3600s; whole persisted units only.", ["30s", "60s", "300s"], 2],
		["model review timeout", "Enter 0.25–60s; whole persisted units only.", ["1s", "2s", "5s", "10s"], 3],
	] as const) {
		const f = fixture({}, bindings(), false, false, 24);
		await f.search(query);
		await f.send(RIGHT, ...Array(downs).fill(DOWN), BACKSPACE, BACKSPACE, "0", ENTER);
		const screen = stripVTControlCharacters(f.panel.render(67).join("\n"));
		for (const preset of presets) assert.match(screen, new RegExp(preset));
		assert.match(screen, /› Custom/);
		assert.match(screen, new RegExp(range.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	}
});

test("validation error wraps to the column width with indent at 68x24", async () => {
	const f = fixture({}, bindings(), false, false, 24);
	await f.search("approval wait");
	await f.send(RIGHT, DOWN, DOWN, BACKSPACE, BACKSPACE, "0", ENTER);
	const right = f.panel.render(68).map((line) => {
		const parts = stripVTControlCharacters(line).split("│");
		return parts.length >= 4 ? parts[2]!.slice(1, -1).trimEnd() : "";
	});
	const error = right.filter((line) => /Enter 5–3600s|persisted|units|only\./.test(line));
	assert.ok(error.length >= 2, "error wraps across lines");
	assert.ok(error.every((line) => line.startsWith("  ")), "continuation keeps indent");
	assert.equal(error.map((line) => line.trim()).join(" "), "Enter 5–3600s; whole persisted units only.");
});

test("search arrows move the cursor until the end; Custom arrows stay in the input and dim Back", async () => {
	const f = fixture({ approvalTimeoutMs: 45_000 }, bindings(), false, false, 30, colorTheme);
	await f.search("approval");
	const columns = (line: string) => ["Enter", "←", "→", "Esc"].map((key) => stripVTControlCharacters(line).indexOf(key));
	const listFooter = f.panel.render(88).at(-3)!;
	const listColumns = columns(listFooter);
	await f.send(LEFT, RIGHT);
	assert.match(stripVTControlCharacters(f.panel.render(88).join("\n")), /Enter\s+Change/);
	assert.doesNotMatch(stripVTControlCharacters(f.panel.render(88).join("\n")), /Choose\s+Enter\s+Save/);
	await f.send(RIGHT);
	const editFooter = f.panel.render(88).at(-3)!;
	assert.match(stripVTControlCharacters(editFooter), /Choose\s+Enter\s+Save/);
	assert.deepEqual(columns(editFooter), listColumns, "footer columns stay stable");
	assert.ok(editFooter.includes("\x1b[2mBack\x1b[0m"), "Back is dim while Left moves the Custom cursor");
	assert.ok(!editFooter.includes("\x1b[90mBack\x1b[0m"));
	await f.send(LEFT, "0");
	assert.match(plain(f.panel.render(88).join("\n")), /405/);
	assert.match(stripVTControlCharacters(f.panel.render(88).join("\n")), /Choose\s+Enter\s+Save/);
	await f.send(ESC);
	assert.equal(f.state.writes, 0);
	assert.match(stripVTControlCharacters(f.panel.render(88).join("\n")), /Enter\s+Change/);
});

test("Space-only confirm activates rows and saves edits; Enter+Space keeps Space for search", async () => {
	const f = fixture({ approvalTimeoutMs: 45_000 }, bindings({ "tui.select.confirm": "space" }), false, false, 30, colorTheme);
	await f.search("approval");
	let footer = f.panel.render(88).at(-3)!;
	assert.match(stripVTControlCharacters(footer), /Space\s+Change/);
	assert.ok(footer.includes("\x1b[36m Space \x1b[0m"));
	assert.ok(footer.includes("\x1b[90mChange\x1b[0m"));
	await f.send(" ");
	footer = f.panel.render(88).at(-3)!;
	assert.match(stripVTControlCharacters(footer), /Space\s+Save/);
	assert.ok(footer.includes("\x1b[36m Space \x1b[0m"));
	await f.send(BACKSPACE, BACKSPACE, "5", "0", " ");
	assert.equal(f.state.writes, 1);
	assert.equal(f.state.settings.approvalTimeoutMs, 50_000);
	await f.send(" ", UP, " ");
	assert.equal(f.state.writes, 2);
	assert.equal(f.state.settings.approvalTimeoutMs, 300_000);

	const both = fixture({ approvalTimeoutMs: 45_000 }, bindings({ "tui.select.confirm": ["enter", "space"] }), false, false, 30, colorTheme);
	await both.search("approval wait");
	assert.match(stripVTControlCharacters(both.panel.render(88).join("\n")), /Search\s+approval wait/);
	assert.equal(both.state.writes, 0);
	assert.match(stripVTControlCharacters(both.panel.render(88).at(-3)!), /Enter\s+Change/);
	await both.send(" ");
	assert.equal(both.state.writes, 0);
	assert.match(stripVTControlCharacters(both.panel.render(88).join("\n")), /Search\s+approval wait/);
	await both.send(ENTER);
	assert.match(stripVTControlCharacters(both.panel.render(88).join("\n")), /Enter\s+Save/);
	await both.send(ESC);
});
test("saved Custom value stays shown when a previewing apply moves to a preset", () => {
	let current = 45;
	const setting = valueSetting("Wait", "Wait detail.", [[30, "30"]] as const,
		() => current, (value) => { current = value; return true; },
		{ parse: (input) => /^\d+$/.test(input) ? { value: Number(input) } : undefined, format: String, unit: "s", initial: "60", error: "bad" });
	const edit = setting.edit();
	edit.move(-1);
	assert.equal(current, 30, "preview changed the displayed value");
	const rows = valueRows(th, setting, 80, edit).map((line) => stripVTControlCharacters(line));
	assert.match(rows.at(-1)!, /Custom\s+\[\s*45\s*\]s/);
	assert.match(rows.at(-1)!, /saved/);
});

test("preset edit windows options around the edit cursor at 60x17", async () => {
	const f = fixture({}, bindings(), false, false, 17);
	await f.search("approval wait");
	await f.send(RIGHT, DOWN);
	const screen = plain(f.panel.render(60).join("\n"));
	assert.match(screen, /› 300s/);
});

test("remapped arrows keep Tab opening rows while the search cursor is mid-query", async () => {
	const f = fixture({}, bindings({ "tui.select.up": "left", "tui.select.down": "right" }));
	await f.search("approval");
	await f.send("\x01"); // ctrl+a moves the search cursor to the start of the query
	await f.send(TAB);
	assert.match(stripVTControlCharacters(f.panel.render(88).join("\n")), /Choose[\s\S]*Save/);
});
