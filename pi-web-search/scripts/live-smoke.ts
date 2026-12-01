import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	createAgentSession, DefaultResourceLoader,
	ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { isolatedEnvironment, runCommand, withTemporaryDirectory } from "./validation.ts";

const script = fileURLToPath(import.meta.url);
const sourceRoot = resolve(dirname(script), "..");

// Opt-in live requests only. Never use the operator's config, keys, or gh login.
if (process.argv[2] !== "--child") {
	const artifact = resolve(process.argv[2] ?? sourceRoot);
	withTemporaryDirectory("pi-web-search-live space-", (root) => {
		// Brave is optional and key-required: only this explicit opt-in reaches the child.
		const braveKey = process.env.BRAVE_API_KEY?.trim();
		const env = { ...isolatedEnvironment(root), PI_OFFLINE: "1", NODE_TEST_CONTEXT: "live-smoke",
			...(braveKey ? { BRAVE_API_KEY: braveKey } : {}),
			...(process.env.PI_WEB_SEARCH_SMOKE_FILTER ? { PI_WEB_SEARCH_SMOKE_FILTER: process.env.PI_WEB_SEARCH_SMOKE_FILTER } : {}) };
		process.stdout.write(runCommand(process.execPath,
			["--experimental-strip-types", script, "--child", artifact], root, env));
	});
} else {
	const artifact = resolve(process.argv[3]);
	const root = process.env.PI_CODING_AGENT_DIR!;
	const configPath = process.env.PI_WEB_SEARCH_CONFIG!;
	const save = (config: object) => writeFileSync(configPath, JSON.stringify(config));
	save({ research: { enabled: true } });
	writeFileSync(join(root, "auth.json"), "{}");
	const settingsManager = SettingsManager.inMemory({ defaultTools: ["search"],
		compaction: { enabled: false }, retry: { enabled: false } });
	const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
		additionalExtensionPaths: [artifact],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json") });
	const { session } = await createAgentSession({ cwd: root, agentDir: root, resourceLoader: loader,
		settingsManager, modelRuntime, sessionManager: SessionManager.inMemory(root) });
	try {
		await session.bindExtensions({});
		const cases: Array<{ name: string; tool: string; provider?: string; config: object; args: Record<string, string | string[]> }> = [
			{ name: "default web", tool: "search", provider: "exa", config: {},
				args: { query: "Node.js AbortSignal.timeout documentation" } },
			{ name: "URL-only local reading", tool: "search", provider: "local", config: { fetch: { jinaFallback: false } },
				args: { urls: ["https://nodejs.org/api/http.html"] } },
			{ name: "default code", tool: "search", provider: "grep", config: {}, args: { query: "useSyncExternalStore", scope: "code" } },
			{ name: "scoped Sourcegraph", tool: "search", provider: "sourcegraph", config: { code: { provider: "sourcegraph", fallback: [] } },
				args: { query: "createServer repo:nodejs/node", scope: "code" } },
			{ name: "direct Parallel search", tool: "search", provider: "parallel", config: { web: { provider: "parallel", fallback: [] } },
				args: { query: "Node.js AbortSignal.timeout documentation" } },
			{ name: "multi-source code", tool: "search", config: { research: { enabled: true } },
				args: { query: "useSyncExternalStore", scope: "code", effort: "thorough" } },
		];
		if (process.env.BRAVE_API_KEY) {
			cases.push({ name: "optional Brave REST search", tool: "search", provider: "brave",
				config: { web: { provider: "brave", fallback: [] } },
				args: { query: "Node.js AbortSignal.timeout documentation" } });
		}
		const selected = cases.filter((sample) => !process.env.PI_WEB_SEARCH_SMOKE_FILTER || sample.name.includes(process.env.PI_WEB_SEARCH_SMOKE_FILTER));
		assert.ok(selected.length, "Smoke filter matched no cases");
		for (const [index, sample] of selected.entries()) {
			save({ ...sample.config, timeoutMs: 15_000 });
			const id = `live-smoke-${index}`;
			session.sessionManager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id, name: sample.tool, arguments: sample.args }],
				api: "openai-responses", provider: "openai", model: "fixture", stopReason: "toolUse", timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
			session.refreshContext();
			const started = Date.now();
			const ctx = session.extensionRunner.createToolContext(id, AbortSignal.timeout(20_000));
			const response = await ctx.executeTool(sample.tool, sample.args);
			const data = response.result.structuredContent as {
				resultId?: string; provider?: string; resultCount?: number; warnings?: string[]; error?: unknown;
				searchResults?: Array<{ ref?: string; url?: string; type?: string; citedText?: string }>;
			};
			console.log(JSON.stringify({ check: sample.name, ms: Date.now() - started, provider: data.provider,
				count: data.resultCount, warnings: data.warnings, error: data.error }));
			assert.equal(response.isError, false, `${sample.name} failed`);
			if (sample.provider) assert.equal(data.provider, sample.provider, `${sample.name} used a fallback instead`);
			assert.ok((data.resultCount ?? 0) > 0, `${sample.name} returned no evidence`);
			if (Array.isArray(sample.args.urls)) {
				const requested = sample.args.urls;
				assert.ok(data.searchResults?.some((hit) => hit.url && requested.includes(hit.url) &&
					["extract", "content"].includes(hit.type ?? "") && hit.citedText), "URL extraction missing");
			}
			if (sample.name.startsWith("URL-only")) {
				assert.ok(data.resultId, "URL-only extraction must offer local continuation");
				const ref = data.searchResults?.[0]?.ref;
				assert.ok(ref, "URL extraction must expose a stable result ref");
				const continued = await ctx.executeTool("search", { ref });
				assert.equal(continued.isError, false, "local continuation failed");
				console.log(JSON.stringify({ check: "local evidence continuation", status: "passed" }));
			}
			if (sample.name === "scoped Sourcegraph") {
				assert.ok(data.searchResults?.every((hit) => hit.url?.startsWith("https://github.com/nodejs/node/blob/")));
			}
		}
		if (!process.env.PI_WEB_SEARCH_SMOKE_FILTER || "URL-only Jina fallback".includes(process.env.PI_WEB_SEARCH_SMOKE_FILTER)) {
			save({ timeoutMs: 15_000 });
			const [{ readUrls }, { resolveSettings }] = await Promise.all([
				import(pathToFileURL(join(artifact, "src/read/index.ts")).href),
				import(pathToFileURL(join(artifact, "src/providers/config.ts")).href),
			]);
			const settings = await resolveSettings();
			assert.ok(!("error" in settings), "Jina smoke settings are invalid");
			const jina = await readUrls({
				query: "", urls: ["https://example.com/"], fetchOnly: true, settings,
			}, {
				transport: {
					resolve: async () => [{ address: "1.1.1.1", family: 4 }],
					connect: async () => ({ status: 503, headers: { "content-type": "text/plain" },
						body: Readable.from(["Synthetic local failure."]) }),
				},
			});
			assert.equal(jina.searchResults?.[0]?.source, "jina", "Jina fallback did not read the page");
			console.log(JSON.stringify({ check: "URL-only Jina fallback", status: "passed" }));
		}
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
}
