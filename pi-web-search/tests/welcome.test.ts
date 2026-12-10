import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_PATH_ENV_VAR } from "../src/providers/config.ts";
import { maybeShowWelcome } from "../src/welcome.ts";

async function isolated(run: (dir: string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "pi-search-welcome-"));
	const previous = process.env[CONFIG_PATH_ENV_VAR];
	process.env[CONFIG_PATH_ENV_VAR] = join(dir, "web-search.json");
	try { await run(dir); }
	finally {
		if (previous === undefined) delete process.env[CONFIG_PATH_ENV_VAR]; else process.env[CONFIG_PATH_ENV_VAR] = previous;
		await rm(dir, { recursive: true, force: true });
	}
}

const notice = "web search ready · no keys needed · /web-search to customise";
function ui(notes: [string, string][]) {
	return { notify: (line: string, type: string) => notes.push([line, type]), select: () => assert.fail("no modal") } as unknown as ExtensionContext["ui"];
}

test("welcome sends one dim info line, never a modal, and only writes the seen sidecar", () => isolated(async (dir) => {
	const notes: [string, string][] = [];
	const ctx = { mode: "tui" as const, hasUI: true, ui: ui(notes) };
	await maybeShowWelcome(ctx);
	await maybeShowWelcome(ctx);
	assert.deepEqual(notes, [[notice, "info"]]);
	assert.deepEqual(await readdir(dir), ["web-search-welcome.json"]);
}));

test("print and RPC runs do not notify or mark welcome seen", () => isolated(async (dir) => {
	const notes: [string, string][] = [];
	for (const mode of ["print", "rpc"] as const) await maybeShowWelcome({ mode, hasUI: true, ui: ui(notes) });
	assert.deepEqual(notes, []);
	assert.deepEqual(await readdir(dir), []);
}));

test("concurrent welcomes preserve a config named like the sidecar and do not overwrite an existing marker", () => isolated(async (dir) => {
	const configPath = join(dir, "web-search-welcome.json");
	const config = '{"web":{"provider":"parallel"}}';
	await writeFile(configPath, config);
	process.env[CONFIG_PATH_ENV_VAR] = configPath;
	const notes: [string, string][] = [];
	const ctx = { mode: "tui" as const, hasUI: true, ui: ui(notes) };
	await Promise.all(Array.from({ length: 24 }, () => maybeShowWelcome(ctx)));
	assert.equal(await readFile(configPath, "utf8"), config);
	assert.deepEqual(await readdir(dir), ["web-search-welcome.json", "web-search-welcome.json.welcome.json"]);
	notes.length = 0;
	await maybeShowWelcome(ctx);
	assert.deepEqual(notes, [], "a later session recognizes the sidecar");

	const marker = join(dir, "web-search-welcome.json.welcome.json");
	await writeFile(marker, "unrecognized existing state");
	await maybeShowWelcome(ctx);
	assert.equal(await readFile(marker, "utf8"), "unrecognized existing state");
}));

test("welcome state does not follow an existing symlink", (t) => isolated(async (dir) => {
	const config = join(dir, "web-search.json");
	await writeFile(config, "{}");
	try {
		await symlink(config, join(dir, "web-search-welcome.json"), "file");
	} catch (error) {
		if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
			t.skip("Windows requires permission to create file symlinks");
			return;
		}
		throw error;
	}
	await maybeShowWelcome({ mode: "tui", hasUI: true, ui: ui([]) });
	assert.equal(await readFile(config, "utf8"), "{}");
}));
