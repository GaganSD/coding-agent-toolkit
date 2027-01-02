import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { discoverAndLoadExtensions, getAgentDir, type ExtensionCommandContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";

const packageRoot = resolve(process.argv[2]);
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const configPath = process.env.PI_WEB_SEARCH_CONFIG;
assert.ok(configPath, "Smoke load requires an isolated config path");
// Only the offline Context7 fixture may receive a network-shaped request.
globalThis.fetch = async (input) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.origin === "https://context7.com" && url.pathname === "/api/v3/search") {
		return Response.json({ infoSnippets: [{ libraryId: "/smoke/fixture", pageId: "https://example.test/smoke",
			content: "Offline package smoke evidence.", rank: 1 }], codeSnippets: [] });
	}
	throw new Error("Package smoke validation must not access the network");
};
const settings = { code: { provider: "context7", fallback: [] } };
writeFileSync(configPath, JSON.stringify({ ...settings, enabled: false }));
// Standalone Pi's package directory contains assets, not a dependency tree.
process.env.PI_PACKAGE_DIR = process.env.HOME;
const loaded = await discoverAndLoadExtensions([packageRoot], packageRoot, getAgentDir());
assert.deepEqual(loaded.errors, [], "Pi must load the packed source entrypoint without compilation");
assert.deepEqual(loaded.warnings, []);
const extension = loaded.extensions.find(({ resolvedPath }) => resolvedPath === resolve(packageRoot, manifest.pi.extensions[0]));
assert.ok(extension, "Installed entrypoint was not loaded");
const configure = extension.commands.get("web-search");
assert.ok(configure, "Packed package must register the settings command");
let status = "";
// Outside the TUI, a bare /web-search posts the settings report as a message.
loaded.runtime.sendMessage = (message) => { status = String(message.content); };
await configure.handler("", { mode: "print", hasUI: false } as unknown as ExtensionCommandContext);
assert.match(status, /Search tool\s+Off/);
const tool = extension.tools.get("search")?.definition;
assert.ok(tool, "Packed package must register the search tool");
const context = { sessionManager: { getSessionId: () => "artifact-smoke" } } as unknown as ExtensionToolContext;
const run = () => tool.execute("smoke", { query: "fixture", scope: "code" }, undefined, undefined, context);
const blocked = await run();
assert.equal(blocked.isError, true);
assert.match((blocked.content[0] as { text: string }).text, /search_disabled/u);
writeFileSync(configPath, JSON.stringify(settings));
const retrieved = await run();
assert.equal(retrieved.isError, false, "Packed package first retrieval failed");
assert.match((retrieved.content[0] as { text: string }).text, /Offline package smoke evidence/u);
const worker = new Worker(new URL("./src/read/worker.mjs", pathToFileURL(packageRoot) + "/"), {
	workerData: { text: `<html><body><article><h1>Smoke fixture</h1><p>${"readable words ".repeat(40)}</p></article></body></html>`, maxChars: 64_000 },
	execArgv: [],
});
try {
	const extracted = await new Promise<{ text?: string } | null>((resolve, reject) => {
		worker.once("message", resolve);
		worker.once("error", reject);
	});
	assert.match(extracted?.text ?? "", /Smoke fixture/u);
} finally {
	await worker.terminate();
}
console.log("Packed TypeScript entrypoint loads, retrieves an offline fixture, and extracts HTML with the installed worker.");
