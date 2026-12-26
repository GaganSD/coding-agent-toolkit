import { test } from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, type KeybindingsConfig } from "@earendil-works/pi-tui";
import { AutomodePanel, type AutomodePanelHost, type TuningKey } from "../src/ui/control-panel/automode-panel.js";
import { parseTuningValue, TUNING_FIELDS } from "../src/settings-editor.js";
import { DEFAULT_SETTINGS, type AutomodeSettings } from "../src/types.js";

const th = { fg: (_: string, text: string) => text, bold: (text: string) => text, style: (text: string) => text } as unknown as Theme;
const DOWN = "\x1b[B", UP = "\x1b[A", RIGHT = "\x1b[C", ESC = "\x1b", ENTER = "\r", TAB = "\t", BACKSPACE = "\x7f";
const bindings = (user: KeybindingsConfig = {}) => new KeybindingsManager(TUI_KEYBINDINGS, user);

function fixture(initial: Partial<AutomodeSettings> = {}, keys = bindings(), halted = false, shellCustomized = false) {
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
	const panel = new AutomodePanel(host, { terminal: { rows: 30 } as never, requestRender() {} }, () => th, keys, () => state.closed++);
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
