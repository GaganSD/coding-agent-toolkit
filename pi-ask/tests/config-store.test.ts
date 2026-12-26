import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DEFAULT_ASK_CONFIG } from "../src/config/defaults.ts";
import {
	AskConfigStore,
	getAskConfigStore,
	resetAskConfigStore,
} from "../src/config/store.ts";

function expectedConfigFile() {
	return {
		schemaVersion: 1,
		answer: DEFAULT_ASK_CONFIG.answer,
		behaviour: DEFAULT_ASK_CONFIG.behaviour,
		expiry: DEFAULT_ASK_CONFIG.expiry,
		keymaps: DEFAULT_ASK_CONFIG.keymaps,
		notifications: DEFAULT_ASK_CONFIG.notifications,
	};
}

async function makeTempPath(name: string): Promise<string> {
	const { mkdtemp } = await import("node:fs/promises");
	const root = await mkdtemp(join(tmpdir(), name));
	return join(root, "pi-ask.json");
}

test("reloading reads edits from the documented config path", async (t) => {
	const { mkdtemp } = await import("node:fs/promises");
	const root = await mkdtemp(join(tmpdir(), "pi-ask-config-reset-"));
	const path = join(root, "extensions", "pi-ask.json");
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	resetAskConfigStore();
	t.after(async () => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		resetAskConfigStore();
		await rm(root, { force: true, recursive: true });
	});

	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify({ behaviour: { showFooterHints: false } }));
	assert.equal((await getAskConfigStore().getConfig()).behaviour.showFooterHints, false);

	await writeFile(path, JSON.stringify({ behaviour: { showFooterHints: true } }));
	resetAskConfigStore();
	assert.equal((await getAskConfigStore().getConfig()).behaviour.showFooterHints, true);
});

test("config store writes defaults when file is missing", async () => {
	const path = await makeTempPath("pi-ask-config-missing-");
	const store = new AskConfigStore(path);

	const result = await store.ensureLoaded();

	assert.deepEqual(result.config, DEFAULT_ASK_CONFIG);
	assert.deepEqual(
		JSON.parse(await readFile(path, "utf-8")),
		expectedConfigFile()
	);
});

test("saving an edit persists it in the versioned config file", async () => {
	const path = await makeTempPath("pi-ask-config-save-");
	const store = new AskConfigStore(path);
	const config = await store.getConfig();

	await store.save({
		...config,
		behaviour: { ...config.behaviour, showFooterHints: false },
	});
	const written = JSON.parse(await readFile(path, "utf-8"));
	assert.deepEqual(written, {
		...expectedConfigFile(),
		behaviour: { ...config.behaviour, showFooterHints: false },
	});
});

test("saving preserves unknown keys in the config file", async () => {
	const path = await makeTempPath("pi-ask-config-unknown-");
	await writeFile(
		path,
		JSON.stringify({
			futureKey: { anything: true },
			behaviour: { showFooterHints: false, futureBehaviour: 1 },
		})
	);
	const store = new AskConfigStore(path);
	const config = await store.getConfig();
	await store.save({
		...config,
		behaviour: { ...config.behaviour, autoSubmitWhenAnsweredWithoutNotes: true },
	});
	const written = JSON.parse(await readFile(path, "utf-8"));
	assert.deepEqual(written.futureKey, { anything: true });
	assert.equal(written.behaviour.futureBehaviour, 1);
	assert.equal(written.behaviour.autoSubmitWhenAnsweredWithoutNotes, true);
});

test("config store removes its temp file after a successful save", async () => {
	const path = await makeTempPath("pi-ask-config-atomic-ok-");
	await new AskConfigStore(path).save(DEFAULT_ASK_CONFIG);

	assert.deepEqual(await readdir(dirname(path)), ["pi-ask.json"]);
});

test("saving through a symlinked config keeps the link", async () => {
	const path = await makeTempPath("pi-ask-config-atomic-link-");
	const real = join(dirname(path), "real.json");
	await writeFile(real, "{}\n");
	await symlink(real, path);
	await new AskConfigStore(path).save(DEFAULT_ASK_CONFIG);

	assert.ok((await lstat(path)).isSymbolicLink());
	assert.equal(
		JSON.parse(await readFile(real, "utf-8")).schemaVersion,
		expectedConfigFile().schemaVersion
	);
});

test("saving with an unresolved symlink never replaces the link", async () => {
	for (const destination of ["missing.json", "pi-ask.json"]) {
		const path = await makeTempPath("pi-ask-config-atomic-unresolved-");
		await symlink(destination, path);

		await assert.rejects(new AskConfigStore(path).save(DEFAULT_ASK_CONFIG));

		assert.ok((await lstat(path)).isSymbolicLink());
		assert.equal(await readlink(path), destination);
		assert.deepEqual(await readdir(dirname(path)), ["pi-ask.json"]);
	}
});

test("atomic saves preserve existing config permissions", {
	skip: process.platform === "win32",
}, async () => {
	for (const mode of [0o600, 0o640, 0o660]) {
		const path = await makeTempPath("pi-ask-config-atomic-mode-");
		await writeFile(path, "{}\n");
		await chmod(path, mode);

		await new AskConfigStore(path).save(DEFAULT_ASK_CONFIG);

		assert.equal((await stat(path)).mode & 0o777, mode);
	}
});

test("atomic saves do not overwrite a read-only config", {
	skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
	const path = await makeTempPath("pi-ask-config-atomic-readonly-");
	await writeFile(path, "{}\n");
	await chmod(path, 0o400);

	await assert.rejects(new AskConfigStore(path).save(DEFAULT_ASK_CONFIG));

	assert.equal(await readFile(path, "utf-8"), "{}\n");
	assert.deepEqual(await readdir(dirname(path)), ["pi-ask.json"]);
});

test("failed rename keeps the original config and removes the temp file", async () => {
	const path = await makeTempPath("pi-ask-config-atomic-fail-");
	const original = `${JSON.stringify(expectedConfigFile(), null, 2)}\n`;
	await writeFile(path, original);
	const store = new AskConfigStore(path, {
		rename: async () => {
			throw new Error("rename blocked");
		},
	});

	await assert.rejects(
		store.save(DEFAULT_ASK_CONFIG),
		/Unable to save ask config at .*rename blocked/
	);
	assert.equal(await readFile(path, "utf-8"), original);
	assert.deepEqual(await readdir(dirname(path)), ["pi-ask.json"]);
});

test("config store leaves invalid files unchanged", async () => {
	const path = await makeTempPath("pi-ask-config-invalid-");
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, "{not json");
	const store = new AskConfigStore(path);
	const result = await store.ensureLoaded();
	assert.deepEqual(result.config, DEFAULT_ASK_CONFIG);
	assert.equal(result.notice?.kind, "error");
	assert.equal(await readFile(path, "utf-8"), "{not json");
});

test("saving refuses invalid existing configs unless reset overwrites them", async () => {
	for (const content of [
		"{not json",
		"[]\n",
		'{"behaviour":{"showFooterHints":"yes"}}',
	]) {
		const path = await makeTempPath("pi-ask-config-refuse-");
		await writeFile(path, content);
		const store = new AskConfigStore(path);

		await assert.rejects(store.save(DEFAULT_ASK_CONFIG));
		assert.equal(await readFile(path, "utf-8"), content);

		await store.save(DEFAULT_ASK_CONFIG, { overwriteInvalid: true });
		assert.deepEqual(
			JSON.parse(await readFile(path, "utf-8")),
			expectedConfigFile()
		);
	}
});

test("saving refuses an unreadable existing config", {
	skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
	const path = await makeTempPath("pi-ask-config-unreadable-");
	await writeFile(path, "{}\n");
	await chmod(path, 0o000);
	try {
		await assert.rejects(new AskConfigStore(path).save(DEFAULT_ASK_CONFIG));
	} finally {
		await chmod(path, 0o600);
	}
	assert.equal(await readFile(path, "utf-8"), "{}\n");
});

test("configs written before expiry existed keep loading with defaults", async () => {
	const path = await makeTempPath("pi-ask-config-legacy-");
	const { expiry: _expiry, behaviour, ...legacy } = expectedConfigFile();
	const { background: _background, ...legacyBehaviour } = behaviour;
	await writeFile(
		path,
		JSON.stringify({
			...legacy,
			behaviour: { ...legacyBehaviour, showFooterHints: false },
			futureKey: { anything: true },
		})
	);
	const result = await new AskConfigStore(path).ensureLoaded();
	assert.equal(result.notice, undefined);
	assert.equal(result.config.behaviour.showFooterHints, false);
	assert.equal(result.config.behaviour.background, true);
	assert.deepEqual(result.config.expiry, { enabled: true, minSeconds: 30 });
});

test("expiry and background settings are normalised", async () => {
	const path = await makeTempPath("pi-ask-config-expiry-");
	await writeFile(
		path,
		JSON.stringify({
			behaviour: { background: false },
			expiry: { enabled: false, minSeconds: 90 },
		})
	);
	const loaded = (await new AskConfigStore(path).ensureLoaded()).config;
	assert.equal(loaded.behaviour.background, false);
	assert.deepEqual(loaded.expiry, { enabled: false, minSeconds: 90 });

	for (const minSeconds of [0, -1]) {
		await writeFile(path, JSON.stringify({ expiry: { minSeconds } }));
		const config = (await new AskConfigStore(path).ensureLoaded()).config;
		assert.deepEqual(config.expiry, { enabled: true, minSeconds: 30 });
	}
});

test("peek reads config without creating the file", async () => {
	const path = await makeTempPath("pi-ask-config-peek-");
	const store = new AskConfigStore(path);
	assert.deepEqual(await store.peek(), DEFAULT_ASK_CONFIG);
	await assert.rejects(readFile(path, "utf-8"), { code: "ENOENT" });

	await writeFile(path, JSON.stringify({ expiry: { enabled: false } }));
	assert.equal((await store.peek()).expiry.enabled, false);
	await writeFile(path, "{not json");
	assert.deepEqual(await store.peek(), DEFAULT_ASK_CONFIG);
	assert.equal(await readFile(path, "utf-8"), "{not json");
});
