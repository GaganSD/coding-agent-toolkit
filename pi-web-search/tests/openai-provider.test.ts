import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { ModelRegistry, ModelRuntime, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { disableStoredCredentials, enableStoredCredentials } from "../src/env.ts";
import { evidenceStore } from "../src/evidence.ts";
import type { WebSearchDetails } from "../src/format.ts";
import webSearchExtension from "../src/index.ts";
import { applyConfig, readWebSearchConfig, resolveSettings, saveSearchSetting } from "../src/providers/config.ts";
import { runParallelSearch, runSearch, type SearchRequest } from "../src/providers/index.ts";
import { PARALLEL_MCP_URL } from "../src/providers/parallel.ts";
import { providerError, type StreamResult } from "../src/providers/types.ts";
import type { SearchSchema } from "../src/search.ts";
import { WebSearchPanel, type PanelContext } from "../src/ui/panel.ts";
import { withConfigFile } from "./fixtures/config.ts";
import { bindings, plainTheme, terminal } from "./fixtures/panel.ts";
import { parallelHttp } from "./fixtures/parallel-http.ts";

const query = "Find the official IANA Example Domains page and cite it.";
const article = "https://www.iana.org/help/example-domains";
const modelId = "gpt-6.2-sol";
const settings = applyConfig("fixture", { openai: { enabled: true } });
const request: SearchRequest = { query, settings };

async function oauthRegistry(path: string, onAuth: () => void): Promise<NonNullable<SearchRequest["modelRegistry"]>> {
	const registry = new ModelRegistry(await ModelRuntime.create({ authPath: join(dirname(path), "auth.json"), modelsPath: join(dirname(path), "models.json") }));
	return {
		getAll: () => registry.getAll(),
		getProvider: (provider) => registry.getProvider(provider),
		isUsingOAuth: ({ provider }) => provider === "openai",
		getApiKeyAndHeaders: async (model) => {
			assert.equal(model.provider, "openai");
			assert.equal(model.id, modelId);
			onAuth();
			return { ok: true, apiKey: "fixture-oauth-access" };
		},
	};
}

function fallbackHit(providerKind: "exa" | "parallel"): StreamResult {
	return { providerKind, text: "", searchResults: [{ url: "https://example.test/fallback" }] };
}

async function recordedSearch() {
	const events: unknown[] = JSON.parse(await readFile(new URL("fixtures/openai-search.json", import.meta.url), "utf8"));
	const replay = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
	return () => new Response(replay, { headers: { "content-type": "text/event-stream" } });
}

test("Pi OAuth search maps recorded streamed citations before supplemental sources without classifier review", async (t) => {
	const replay = await recordedSearch();
	let authCalls = 0;
	let requests = 0;
	t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		assert.equal(String(input), "https://api.openai.com/v1/responses");
		assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-oauth-access");
		const body = JSON.parse(String(init?.body));
		assert.equal(body.model, modelId);
		assert.ok(Array.isArray(body.input));
		assert.ok(body.input.some((item: { role?: string }) => item.role === "developer"));
		assert.deepEqual(body.input.at(-1), { role: "user", content: [{ type: "input_text", text: query }] });
		assert.equal(body.store, false);
		assert.equal(body.stream, true);
		assert.deepEqual(body.include, ["web_search_call.action.sources"]);
		assert.deepEqual(body.tools, [{ type: "web_search", filters: { allowed_domains: ["iana.org"], blocked_domains: ["example.net"] } }]);
		requests++;
		return replay();
	});
	await withConfigFile({}, async (path) => {
		const modelRegistry = await oauthRegistry(path, () => authCalls++);
		const { openaiSearch } = await import("../src/providers/openai.ts");
		const req = { ...request, modelRegistry, filters: { domains: ["iana.org", "-example.net"] } };
		for (let i = 0; i < 2; i++) {
			const result = await runSearch(req, {
				transports: { openai: openaiSearch, exa: async () => assert.fail("Exa should not run") },
				reviewRelevance: async () => assert.fail("OpenAI should not be reviewed"),
			});
			assert.equal(result.providerKind, "openai");
			assert.deepEqual(result.searchResults?.[0], { url: article, title: "Example Domains", source: "openai" });
			assert.ok(result.searchResults?.some((hit) => hit.url === "https://www.iana.org/domains/reserved"));
			assert.equal(result.searchResults?.filter((hit) => hit.url === article).length, 1);
			assert.deepEqual(result.sources?.[0], { url: article, title: "Example Domains" });
		}
		assert.equal(authCalls, 2);
		assert.equal(requests, 2);
	});
});

test("signed-out ChatGPT search falls back to Exa without sending a request", async (t) => {
	t.mock.method(globalThis, "fetch", async () => assert.fail("signed-out fallback must not touch the network"));
	const { openaiSearch } = await import("../src/providers/openai.ts");
	await withConfigFile({}, async (path) => {
		const registry = await oauthRegistry(path, () => assert.fail("non-OAuth credentials must not be resolved"));
		const result = await runSearch({ ...request, modelRegistry: { ...registry, isUsingOAuth: () => false } }, {
			transports: { openai: openaiSearch, exa: async () => fallbackHit("exa"), parallel: async () => assert.fail("Exa succeeded") },
		});
		assert.equal(result.providerKind, "exa");
		assert.match(result.warnings?.join("\n") ?? "", /openai failed \(missing_credentials\)/u);
	});
});

for (const status of [429, 200]) {
	test(`ChatGPT plan usage limit (${status}) falls back to Exa, then Parallel`, async (t) => {
		const calls: string[] = [];
		const error = { code: "usage_limit_reached", message: "Plan quota reached (private diagnostic)" };
		t.mock.method(globalThis, "fetch", async () => {
			calls.push("openai");
			return status === 429 ? new Response(JSON.stringify({ error }), { status }) : new Response(
				`data: ${JSON.stringify({ type: "response.failed", response: { status: "failed", error } })}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		await withConfigFile({}, async (path) => {
			const modelRegistry = await oauthRegistry(path, () => undefined);
			const { openaiSearch } = await import("../src/providers/openai.ts");
			const result = await runSearch({ ...request, modelRegistry }, { transports: {
				openai: openaiSearch,
				exa: async () => { calls.push("exa"); throw providerError("network_error", "Exa offline"); },
				parallel: async () => { calls.push("parallel"); return fallbackHit("parallel"); },
			} });
			assert.deepEqual(calls, ["openai", "exa", "parallel"]);
			assert.equal(result.providerKind, "parallel");
			assert.match(result.warnings?.join("\n") ?? "", /openai failed \(rate_limited\)/u);
			assert.doesNotMatch(result.warnings?.join("\n") ?? "", /private diagnostic/u);
		});
	});
}

test("multi-source retrieval does not spend ChatGPT plan quota", async () => {
	const result = await runParallelSearch(request, { family: "web", transports: {
		openai: async () => assert.fail("ChatGPT search should not participate in multi-source ranking"),
		exa: async () => fallbackHit("exa"), parallel: async () => fallbackHit("parallel"),
	} });
	assert.deepEqual(result.providers, ["exa", "parallel"]);
});

test("registered search honors the opt-in and reads a cited hit ref offline", async (t) => {
	const replay = await recordedSearch();
	const parallel = parallelHttp();
	let authCalls = 0;
	let openaiCalls = 0;
	t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		if (String(input) === PARALLEL_MCP_URL) return parallel.fetch(input, init);
		assert.equal(String(input), "https://api.openai.com/v1/responses");
		openaiCalls++;
		return replay();
	});
	const tools: ToolDefinition<typeof SearchSchema, WebSearchDetails>[] = [];
	const pi = { on() {}, registerCommand() {}, registerTool: (tool: typeof tools[number]) => tools.push(tool) };
	const owner = "registered-openai-fixture";
	t.after(() => { disableStoredCredentials(); evidenceStore.clear(owner); });
	await withConfigFile({ web: { provider: "parallel", fallback: [] } }, async (path) => {
		webSearchExtension(pi as unknown as ExtensionAPI);
		enableStoredCredentials(join(dirname(path), "auth.json"));
		const tool = tools.find(({ name }) => name === "search");
		assert.ok(tool?.outputSchema);
		const modelRegistry = await oauthRegistry(path, () => authCalls++);
		const ctx = { modelRegistry, sessionManager: { getSessionId: () => owner } } as unknown as Parameters<typeof tool.execute>[4];
		const execute = (id: string, args: Parameters<typeof tool.execute>[1]) => tool.execute(id, args, undefined, undefined, ctx);

		const before = await execute("default", { query });
		assert.equal(before.isError, false);
		assert.equal(before.details.provider, "parallel");
		assert.deepEqual([authCalls, openaiCalls, parallel.calls.length], [0, 0, 1]);

		await saveSearchSetting({ kind: "set", field: "openai", value: true });
		const found = await execute("chatgpt", { query });
		assert.equal(found.isError, false, JSON.stringify(found.structuredContent));
		assert.ok(Check(tool.outputSchema, found.structuredContent));
		assert.equal(found.details.provider, "openai");
		assert.ok(found.details.grounded);
		assert.deepEqual(found.details.sources?.[0], { url: article, title: "Example Domains" });
		assert.ok(found.details.searchResults?.some(({ url }) => url === "https://www.iana.org/domains/reserved"));
		const hit = found.details.searchResults?.[0];
		assert.equal(hit?.url, article);
		assert.equal(hit.title, "Example Domains");
		assert.ok(hit.ref);
		assert.match(JSON.stringify(found.content), /reserved for use in documentation/u);
		assert.deepEqual([authCalls, openaiCalls, parallel.calls.length], [1, 1, 1]);

		const read = await execute("read", { ref: hit.ref });
		assert.equal(read.isError, false);
		assert.ok(Check(tool.outputSchema, read.structuredContent));
		assert.equal(read.details.provider, "openai");
		assert.equal(read.details.ref, hit.ref);
		assert.equal(read.details.searchResults?.[0].url, article);
		assert.equal(read.details.searchResults?.[0].title, hit.title);
		assert.deepEqual([authCalls, openaiCalls, parallel.calls.length], [1, 1, 1]);

		await saveSearchSetting({ kind: "set", field: "openai", value: false });
		const off = await execute("off", { query });
		assert.deepEqual(off.details.searchResults?.map(({ url }) => url), before.details.searchResults?.map(({ url }) => url));
		assert.equal(off.details.provider, "parallel");
		assert.deepEqual([authCalls, openaiCalls, parallel.calls.length], [1, 1, 2]);
	});
});

test("ChatGPT plan search uses the existing On/Off panel interaction", () => withConfigFile({}, async (path) => {
	const current = await resolveSettings(path);
	const make = (row: "thorough" | "openai") => new WebSearchPanel(current, row, terminal, () => plainTheme, bindings(), {} as PanelContext, () => {});
	const panel = make("openai");
	const other = make("thorough");
	const values = (row: WebSearchPanel) => row.options().map(({ label, current }) => ({ label, current }));
	const [up, down, enter, escape] = ["\x1b[A", "\x1b[B", "\r", "\x1b"];
	const press = async (...keys: string[]) => { for (const key of keys) await panel.handleInput(key); };
	const saved = async () => JSON.parse(await readFile(path, "utf8"));
	try {
		assert.deepEqual(values(panel), values(other));
		assert.match(panel.render(96).join("\n"), /ChatGPT plan search[\s\S]*Uses ChatGPT plan quota/u);
		await press(enter, up);
		assert.equal(panel.right, true);
		assert.deepEqual(await saved(), {});
		await press(escape);
		assert.equal(panel.right, false);
		assert.deepEqual(await saved(), {});
		await press(enter, enter);
		assert.deepEqual(await saved(), { openai: { enabled: true } });
		await press(down, enter);
		assert.deepEqual(await saved(), { openai: { enabled: false } });
	} finally { panel.finish(); other.finish(); }
}));

test("legacy config stays opted out and unrelated saves do not write an OpenAI setting", async () => {
	const legacy = { web: { provider: "parallel", fallback: ["exa"] }, research: { enabled: false }, maxResults: 3 };
	await withConfigFile(legacy, async (path) => {
		assert.deepEqual(await readWebSearchConfig(path), { status: "ok", path, config: legacy });
		const resolved = await resolveSettings(path);
		assert.ok(!("error" in resolved));
		assert.equal("openaiEnabled" in resolved, false);
		const result = await runSearch({ ...request, settings: resolved }, { transports: {
			openai: async () => assert.fail("ChatGPT search is off by default"),
			parallel: async () => fallbackHit("parallel"),
		} });
		assert.equal(result.providerKind, "parallel");
		await saveSearchSetting({ kind: "set", field: "maxResults", value: 5 });
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...legacy, maxResults: 5 });
	});
});
