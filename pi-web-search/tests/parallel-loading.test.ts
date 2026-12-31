import assert from "node:assert/strict";
import fs, { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_PATH_ENV_VAR } from "../src/providers/config.ts";
import type { SearchInput } from "../src/search.ts";

// Native Node waits for in-flight modules, so only Pi's jiti loader exposes these races (#271).
async function loadExtension(root: string) {
	const loaded = await discoverAndLoadExtensions([fileURLToPath(new URL("../src/index.ts", import.meta.url))], root, root);
	assert.deepEqual(loaded.errors, []);
	return loaded;
}

async function loadThroughPi(root: string) {
	const tool = (await loadExtension(root)).extensions[0].tools.get("search")?.definition;
	assert.ok(tool);
	return (query: SearchInput) => tool.execute("call", query, undefined, undefined, { cwd: root } as Parameters<typeof tool.execute>[4]);
}

async function withRoot(run: (root: string) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), "pi-web-search-loading-"));
	const prior = process.env[CONFIG_PATH_ENV_VAR];
	process.env[CONFIG_PATH_ENV_VAR] = join(root, "web-search.json");
	try {
		await run(root);
	} finally {
		if (prior === undefined) delete process.env[CONFIG_PATH_ENV_VAR];
		else process.env[CONFIG_PATH_ENV_VAR] = prior;
		await rm(root, { recursive: true, force: true });
	}
}

test("parallel first searches all run under Pi's loader", () => withRoot(async (root) => {
	// Search off keeps this offline: the disabled error comes from execute.ts itself.
	await writeFile(join(root, "web-search.json"), JSON.stringify({ enabled: false }));
	const search = await loadThroughPi(root);
	const results = await Promise.all(["one", "two", "three"].map((query) => search({ query })));
	for (const result of results) assert.match(JSON.stringify(result), /search_disabled/);
}));

test("a first multi-query search sends every query under Pi's loader", (t) => withRoot(async (root) => {
	await writeFile(join(root, "web-search.json"), JSON.stringify({ web: { provider: "exa", fallback: [] } }));
	const fetched = t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 400 }));
	const search = await loadThroughPi(root);
	await search({ query: ["one", "two", "three"] });
	assert.equal(fetched.mock.callCount(), 3);
}));

test("parallel first URL reads all run under Pi's loader", (t) => withRoot(async (root) => {
	const search = await loadThroughPi(root);
	// Real config reads usually stagger the calls; resolve them together to force overlapping reader imports.
	const readFile = t.mock.method(fs, "readFile", async () => "{}");
	syncBuiltinESMExports();
	t.after(() => { readFile.mock.restore(); syncBuiltinESMExports(); });
	const results = await Promise.all([1, 2, 3].map(() => search({ urls: ["http://localhost/"] })));
	for (const result of results) assert.match(JSON.stringify(result), /blocked_private_network/);
}));

test("concurrent first /web-search commands all open settings under Pi's loader", (t) => withRoot(async (root) => {
	const loaded = await loadExtension(root);
	const command = loaded.extensions[0].commands.get("web-search");
	assert.ok(command);
	const thrice = (ctx: unknown) => Promise.all([1, 2, 3].map(() => command.handler("", ctx as ExtensionCommandContext)));
	// Resolve config reads together so they cannot stagger the summary imports.
	const readFile = t.mock.method(fs, "readFile", async () => "{}");
	syncBuiltinESMExports();
	t.after(() => { readFile.mock.restore(); syncBuiltinESMExports(); });

	const reports: string[] = [];
	loaded.runtime.sendMessage = (message) => { reports.push(String(message.content)); };
	await thrice({ mode: "print", hasUI: false });
	assert.equal(reports.filter((report) => /Search tool\s+On/.test(report)).length, 3, reports.join("\n"));

	const errors: string[] = [];
	let opened = 0;
	await thrice({ mode: "tui", hasUI: true, ui: { custom: async () => { opened++; }, notify: (message: string) => { errors.push(message); } } });
	assert.deepEqual({ opened, errors }, { opened: 3, errors: [] });
}));
