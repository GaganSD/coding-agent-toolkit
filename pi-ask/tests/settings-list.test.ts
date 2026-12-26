import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_ASK_CONFIG } from "../src/config/defaults.ts";
import type { AskConfig } from "../src/config/schema.ts";
import type { AskConfigNotice, AskConfigSaveOptions } from "../src/config/store.ts";
import { AskSettingsList } from "../src/ui/settings-list.ts";

const DOWN = "\x1b[B", UP = "\x1b[A", ESC = "\x1b", ENTER = "\r";
const LABELS = ["Auto-submit", "Confirm dismiss", "Double-press shortcuts", "Footer hints", "Notifications", "Background questions", "Question expiry", "Expiry minimum", "Reset config to defaults"];

function plainTheme() {
	return { bg: (_: string, text: string) => text, fg: (_: string, text: string) => text, bold: (text: string) => text, style: (text: string) => text };
}

function createList(options: {
	notice?: AskConfigNotice;
	onClose?: () => void;
	onSave?: (config: AskConfig, saveOptions?: AskConfigSaveOptions) => Promise<AskConfig>;
	rows?: number;
	savedConfig?: AskConfig;
} = {}) {
	return new AskSettingsList(plainTheme() as never, {
		configPath: "/tmp/pi-ask.json",
		notice: options.notice,
		onClose: options.onClose ?? (() => {}),
		onSave: options.onSave ?? ((config) => Promise.resolve(config)),
		savedConfig: options.savedConfig ?? structuredClone(DEFAULT_ASK_CONFIG),
		tui: { terminal: { rows: options.rows ?? 30 } as never, requestRender() {} },
	});
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("settings panel renders every setting, reload section, config path and load notice", () => {
	const list = createList({ notice: { kind: "warning", text: "Load warning." } });
	const text = list.render(88).join("\n");
	for (const label of LABELS) assert.ok(text.includes(label), label);
	assert.match(text, /Agent tool · requires \/reload/);
	assert.ok(text.includes("/tmp/pi-ask.json"));
	assert.ok(text.includes("Load warning."));
});

test("settings panel stays within narrow render width and still shows the config path", () => {
	const lines = createList().render(28);
	assert(lines.every((line) => visibleWidth(line) <= 28));
	assert.ok(lines.join("\n").includes("/tmp/pi-ask.json"));
});

test("moving previews, Esc restores, and Enter saves once without changing other settings", async () => {
	const saves: AskConfig[] = [];
	const list = createList({ onSave: async (config) => { saves.push(config); return config; } });
	list.handleInput(ENTER);
	list.handleInput(DOWN);
	assert.equal(saves.length, 0);
	assert.match(list.render(88).join("\n"), /› On/);
	list.handleInput(ESC);
	assert.match(list.render(88).join("\n"), /● Off/);
	list.handleInput(ENTER);
	list.handleInput(DOWN);
	list.handleInput(ENTER);
	await tick();
	assert.equal(saves.length, 1);
	assert.deepEqual(saves[0], {
		...DEFAULT_ASK_CONFIG,
		behaviour: { ...DEFAULT_ASK_CONFIG.behaviour, autoSubmitWhenAnsweredWithoutNotes: true },
	});
});

test("save failures show the error and revert the value", async () => {
	const list = createList({ onSave: () => Promise.reject(new Error("disk nope")) });
	list.handleInput(ENTER);
	list.handleInput(DOWN);
	list.handleInput(ENTER);
	await tick();
	const text = list.render(88).join("\n");
	assert.ok(text.includes("disk nope"));
	assert.match(text, /● Off/);
});

test("load warnings stay visible until a successful save", async () => {
	const warning = "Unable to save ask config; edit it manually.";
	const list = createList({ notice: { kind: "warning", text: warning } });
	assert.ok(list.render(88).join("\n").includes(warning));
	list.handleInput(ENTER);
	list.handleInput(DOWN);
	list.handleInput(ENTER);
	await tick();
	assert.ok(!list.render(88).join("\n").includes(warning));
});

test("configured settingsModal navigation, toggle and close keys work", async () => {
	let saved: AskConfig | undefined;
	let closed = false;
	const config = structuredClone(DEFAULT_ASK_CONFIG);
	config.keymaps.settingsModal = { ...config.keymaps.settingsModal, nextOption: ["j"], previousOption: ["k"], toggle: ["x"], close: ["q"] };
	const list = createList({
		onClose: () => { closed = true; },
		onSave: async (next) => { saved = next; return next; },
		savedConfig: config,
	});
	list.handleInput("j");
	list.handleInput("j");
	list.handleInput("k");
	list.handleInput("x");
	list.handleInput("j");
	list.handleInput("x");
	await tick();
	assert.equal(saved?.behaviour.confirmDismissWhenDirty, false);
	list.handleInput("q");
	assert.equal(closed, true);
});

test("reset asks for confirmation and then saves defaults", async () => {
	const saves: AskConfig[] = [];
	const saveOptions: Array<AskConfigSaveOptions | undefined> = [];
	const config = structuredClone(DEFAULT_ASK_CONFIG);
	config.behaviour.autoSubmitWhenAnsweredWithoutNotes = true;
	config.behaviour.showFooterHints = false;
	config.notifications.enabled = false;
	const list = createList({
		onSave: async (next, options) => { saves.push(next); saveOptions.push(options); return next; },
		savedConfig: config,
	});
	list.handleInput(UP);
	list.handleInput(ENTER);
	assert.equal(saves.length, 0);
	assert.match(list.render(88).join("\n"), /confirm reset/);
	list.handleInput(ENTER);
	await tick();
	assert.equal(saves.length, 1);
	assert.deepEqual(saves[0], DEFAULT_ASK_CONFIG);
	assert.deepEqual(saveOptions, [{ overwriteInvalid: true }]);
});

test("expiry minimum uses presets and a Custom seconds field", async () => {
	const saves: AskConfig[] = [];
	const list = createList({ onSave: async (next) => { saves.push(next); return next; } });
	for (let index = 0; index < 7; index++) list.handleInput(DOWN);
	list.handleInput(ENTER);
	list.handleInput(DOWN);
	list.handleInput(DOWN);
	list.handleInput(ENTER);
	await tick();
	assert.equal(saves.at(-1)?.expiry.minSeconds, 300);
	list.handleInput(ENTER);
	list.handleInput(DOWN);
	list.handleInput("\x7f");
	list.handleInput("\x7f");
	list.handleInput("9");
	list.handleInput("0");
	list.handleInput(ENTER);
	await tick();
	assert.equal(saves.at(-1)?.expiry.minSeconds, 90);
	assert.match(list.render(88).join("\n"), /Custom\s+\[\s*90\s*\]s/);
});


test("Space confirms as the sole toggle binding or in edit mode without text input", async () => {
	const saves: AskConfig[] = [];
	const config = structuredClone(DEFAULT_ASK_CONFIG);
	config.keymaps.settingsModal = { ...config.keymaps.settingsModal, toggle: ["space"] };
	const list = createList({ savedConfig: config, onSave: async (next) => { saves.push(next); return next; } });
	assert.match(list.render(88).join("\n"), /Space\s+Change/);
	list.handleInput(" ");
	assert.match(list.render(88).join("\n"), /Choose/);
	list.handleInput(DOWN);
	list.handleInput(" ");
	await tick();
	assert.equal(saves[0]?.behaviour.autoSubmitWhenAnsweredWithoutNotes, true);

	const defaultSaves: AskConfig[] = [];
	const normal = createList({ onSave: async (next) => { defaultSaves.push(next); return next; } });
	const text = normal.render(88).join("\n");
	assert.match(text, /Enter\s+Change/);
	assert.doesNotMatch(text, /Space\s+Change/);
	normal.handleInput(" ");
	assert.doesNotMatch(normal.render(88).join("\n"), /Choose/);
	normal.handleInput("\x7f");
	normal.handleInput(ENTER);
	normal.handleInput(DOWN);
	normal.handleInput(" ");
	await tick();
	assert.equal(defaultSaves[0]?.behaviour.autoSubmitWhenAnsweredWithoutNotes, true);
});

test("editing keeps the selected option and wrapped validation error visible", () => {
	const notice: AskConfigNotice = {
		kind: "error",
		text: "Config was invalid or unsupported. Loaded defaults for this session and left the config file unchanged. Edit the config file or run /reload after fixing it.",
	};
	for (const [width, rows, shownNotice] of [[88, 22, notice], [67, 22, undefined], [28, 22, undefined]] as const) {
		const list = createList({ notice: shownNotice, rows });
		for (let index = 0; index < 7; index++) list.handleInput(DOWN);
		list.handleInput(ENTER);
		list.handleInput(UP);
		list.handleInput("\x7f");
		list.handleInput("\x7f");
		list.handleInput("x");
		list.handleInput(ENTER);
		const text = list.render(width).join("\n").replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
		assert.match(text, /› Custom/, `${width}: selected option`);
		assert.match(text, /Enter seconds greater than 0\./, `${width}: wrapped validation error`);
	}
});

test("overlapping saves ignore an older settle and keep the latest state", async () => {
	for (const settle of ["resolve", "reject"] as const) {
		const pending: Array<{ config: AskConfig; resolve: (config: AskConfig) => void; reject: (error: Error) => void }> = [];
		const list = createList({
			onSave: config => new Promise((resolve, reject) => pending.push({ config, resolve, reject })),
		});
		list.handleInput(ENTER);
		list.handleInput(DOWN);
		list.handleInput(ENTER);
		list.handleInput(DOWN);
		list.handleInput(ENTER);
		list.handleInput(DOWN);
		list.handleInput(ENTER);
		assert.equal(pending.length, 2);
		pending[1]!.resolve(pending[1]!.config);
		await tick();
		assert.match(list.render(88).join("\n"), /● Off/);
		if (settle === "resolve") pending[0]!.resolve(pending[0]!.config);
		else pending[0]!.reject(new Error("stale failure"));
		await tick();
		const text = list.render(88).join("\n");
		assert.match(text, /● Off/);
		assert.doesNotMatch(text, /stale failure/);
	}
});

test("latest save failure shows the error and reverts to the last saved state", async () => {
	let calls = 0;
	const list = createList({
		onSave: config => ++calls === 1 ? Promise.resolve(config) : Promise.reject(new Error("disk nope")),
	});
	list.handleInput(ENTER);
	list.handleInput(DOWN);
	list.handleInput(ENTER);
	await tick();
	list.handleInput(DOWN);
	list.handleInput(ENTER);
	list.handleInput(DOWN);
	list.handleInput(ENTER);
	await tick();
	const text = list.render(88).join("\n");
	assert.ok(text.includes("disk nope"));
	assert.match(text, /● On/);
});

test("each advertised dismiss key closes the panel only once", () => {
	for (const key of [ESC, "\u0003", "?"]) {
		let closed = 0;
		const list = createList({ onClose: () => { closed += 1; } });
		list.handleInput(key);
		assert.equal(closed, 1, JSON.stringify(key));
		list.dispose();
		assert.equal(closed, 1);
	}
});
