import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_ASK_CONFIG } from "../src/config/defaults.ts";
import type { AskConfig } from "../src/config/schema.ts";
import type { AskConfigNotice } from "../src/config/store.ts";
import { AskSettingsList } from "../src/ui/settings-list.ts";

const savedConfig: AskConfig = {
	answer: {
		...DEFAULT_ASK_CONFIG.answer,
	},
	behaviour: {
		autoSubmitWhenAnsweredWithoutNotes: false,
		background: true,
		confirmDismissWhenDirty: true,
		doublePressReviewShortcuts: true,
		showFooterHints: true,
	},
	expiry: { ...DEFAULT_ASK_CONFIG.expiry },
	keymaps: DEFAULT_ASK_CONFIG.keymaps,
	notifications: {
		channels: ["bell"],
		enabled: true,
	},
};

function plainTheme() {
	return {
		bg(_color: string, text: string) {
			return text;
		},
		fg(_color: string, text: string) {
			return text;
		},
	};
}

function createList(
	options: {
		notice?: AskConfigNotice;
		onClose?: () => void;
		onSave?: (config: AskConfig) => Promise<AskConfig>;
		savedConfig?: AskConfig;
	} = {}
) {
	const onClose =
		options.onClose ??
		(() => {
			// test callback intentionally unused
		});
	return new AskSettingsList(plainTheme(), {
		configPath: "/tmp/pi-ask.json",
		notice: options.notice,
		onClose,
		onSave: options.onSave ?? ((config) => Promise.resolve(config)),
		savedConfig: options.savedConfig ?? savedConfig,
		tui: {
			requestRender() {
				// no-op in tests
			},
		},
	});
}

test("settings list renders behaviour settings and config path", () => {
	const list = createList();
	const text = list.render(72).join("\n");

	assert.match(text, /Auto-submit when answered without notes[^\n]*\[off\]/);
	assert.match(text, /Confirm dismiss when dirty[^\n]*\[on\]/);
	assert(text.includes("Edit this config file to customize"));
	assert(text.includes("keymaps"));
	assert(text.includes("notifications"));
	assert(text.includes("extraction settings"));
	assert(text.includes("/tmp/pi-ask.json"));
	assert(text.includes("Esc / Ctrl+C / ? to close"));
});

test("settings list stays within narrow render width", () => {
	const list = createList();
	const lines = list.render(28);

	assert(lines.every((line) => visibleWidth(line) <= 28));
	const text = lines.join("\n");
	assert(text.includes("/tmp/pi-ask"));
});

test("settings list persists a toggle immediately without changing other settings", async () => {
	let saved: AskConfig | undefined;
	const list = createList({
		onSave: (config) => {
			saved = config;
			return Promise.resolve(config);
		},
	});

	list.handleInput(" ");
	await new Promise((resolve) => setImmediate(resolve));

	assert.deepEqual(saved, {
		...savedConfig,
		behaviour: { ...savedConfig.behaviour, autoSubmitWhenAnsweredWithoutNotes: true },
	});
});

test("settings list shows save failures and reverts the toggle", async () => {
	const list = createList({
		onSave: () => Promise.reject(new Error("disk nope")),
	});

	list.handleInput(" ");
	await new Promise((resolve) => setImmediate(resolve));

	const text = list.render(72).join("\n");
	assert(text.includes("disk nope"));
	assert.match(text, /Auto-submit when answered without notes[^\n]*\[off\]/);
});

test("settings list shows load warnings until a successful save", async () => {
	const warning = "Unable to save ask config; edit it manually.";
	const list = createList({ notice: { kind: "warning", text: warning } });
	assert.ok(list.render(72).join("\n").includes(warning));

	list.handleInput(" ");
	await new Promise((resolve) => setImmediate(resolve));

	assert.ok(!list.render(72).join("\n").includes(warning));
});

test("settings list uses configured navigation, toggle, and close keys", async () => {
	let saved: AskConfig | undefined;
	let closed = false;
	const customConfig: AskConfig = {
		...savedConfig,
		keymaps: {
			...savedConfig.keymaps,
			settingsModal: {
				...savedConfig.keymaps.settingsModal,
				nextOption: ["j"],
				previousOption: ["k"],
				toggle: ["x"],
				close: ["q"],
			},
		},
	};
	const list = createList({
		onClose: () => {
			closed = true;
		},
		onSave: (config) => {
			saved = config;
			return Promise.resolve(config);
		},
		savedConfig: customConfig,
	});

	list.handleInput("j");
	list.handleInput("j");
	list.handleInput("k");
	list.handleInput("x");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(saved?.behaviour.confirmDismissWhenDirty, false);

	list.handleInput("q");
	assert.ok(closed);
});

test("settings list resets config to defaults after double press", async () => {
	let saveCount = 0;
	let saved: AskConfig | undefined;
	const customConfig: AskConfig = {
		...savedConfig,
		behaviour: {
			...savedConfig.behaviour,
			autoSubmitWhenAnsweredWithoutNotes: true,
			showFooterHints: false,
		},
		notifications: {
			...savedConfig.notifications,
			enabled: false,
		},
	};
	const list = createList({
		onSave: (config) => {
			saveCount += 1;
			saved = config;
			return Promise.resolve(config);
		},
		savedConfig: customConfig,
	});

	list.handleInput("\x1b[A");
	list.handleInput(" ");
	assert.equal(saveCount, 0);
	assert(list.render(72).join("\n").includes("[confirm reset]"));

	list.handleInput(" ");
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(saveCount, 1);
	assert.deepEqual(saved, DEFAULT_ASK_CONFIG);
});

test("each advertised dismiss key closes the settings only once", () => {
	for (const key of ["\u001b", "\u0003", "?"]) {
		let closed = 0;
		const list = createList({ onClose: () => { closed += 1; } });

		list.handleInput(key);
		assert.equal(closed, 1, JSON.stringify(key));
		list.dispose();
		assert.equal(closed, 1, "disposal must not close an already dismissed overlay");
	}
});

test("settings list toggles expiry, notes it applies on reload, and shows the floor", async () => {
	const saves: AskConfig[] = [];
	const list = createList({
		onSave: (config) => {
			saves.push(config);
			return Promise.resolve(config);
		},
	});
	const text = list.render(72).join("\n");
	assert(text.includes("After /reload"));
	assert(text.includes("Question expiry"));
	assert(text.includes("Expiry minimum"));
	assert(text.includes("[30s]"));

	for (let index = 0; index < 6; index++) {
		list.handleInput("\u001b[B");
	}
	assert(list.render(72).join("\n").includes("takes effect after /reload"));
	list.handleInput(" ");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(saves.at(-1)?.expiry.enabled, false);
	assert.equal(saves.at(-1)?.expiry.minSeconds, 30);

	// The floor is shown for reference; toggling it saves nothing.
	list.handleInput("\u001b[B");
	list.handleInput(" ");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(saves.length, 1);
});
