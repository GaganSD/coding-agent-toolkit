import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { CONFIG_PATH_ENV_VAR } from "../src/providers/config.ts";

// Native Node waits for in-flight modules, so only Pi's jiti loader exposes these races (#271).
async function loadThroughPi(path: string, root: string) {
	const loaded = await discoverAndLoadExtensions([fileURLToPath(new URL(path, import.meta.url))], root, root);
	assert.deepEqual(loaded.errors, []);
	return loaded.extensions[0];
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
	const extension = await loadThroughPi("../src/index.ts", root);
	const tool = extension.tools.get("search");
	assert.ok(tool);
	type ToolContext = Parameters<typeof tool.definition.execute>[4];
	const results = await Promise.allSettled(["one", "two", "three"].map((query) =>
		tool.definition.execute(query, { query }, undefined, undefined, { cwd: root } as ToolContext)));
	for (const result of results) {
		assert.equal(result.status, "fulfilled", result.status === "rejected" ? String(result.reason) : "");
		assert.match(JSON.stringify(result), /search_disabled/);
	}
}));

test("parallel first URL reads share one loaded reader under Pi's loader", () => withRoot(async (root) => {
	await loadThroughPi("./fixtures/reader-race-extension.ts", root);
}));
