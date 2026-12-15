import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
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
const accountId = "fixture-account";
const routes = {
	openai: { endpoint: "https://api.openai.com/v1/responses", token: "fixture-oauth-access" },
	"openai-codex": {
		endpoint: "https://chatgpt.com/backend-api/codex/responses",
		token: `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url")}.fixture-signature`,
	},
};
type OAuthProvider = keyof typeof routes;
type SearchRegistry = NonNullable<SearchRequest["modelRegistry"]>;

async function oauthRegistry(path: string, provider: OAuthProvider, onAuth: () => void, expectedModel = modelId): Promise<SearchRegistry> {
	const registry = new ModelRegistry(await ModelRuntime.create({ authPath: join(dirname(path), "auth.json"), modelsPath: join(dirname(path), "models.json") }));
	return {
		getAll: () => registry.getAll(),
		getProvider: (id) => registry.getProvider(id),
		isUsingOAuth: (model) => model.provider === provider,
		getApiKeyAndHeaders: async (model) => {
			assert.equal(model.provider, provider);
			assert.equal(model.id, expectedModel);
			onAuth();
			return { ok: true, apiKey: routes[provider].token };
		},
	};
}

function assertRoute(provider: OAuthProvider, input: Parameters<typeof fetch>[0], init?: RequestInit) {
	assert.equal(String(input), routes[provider].endpoint);
	const headers = new Headers(init?.headers);
	assert.ok(headers.get("authorization") === `Bearer ${routes[provider].token}`, "Pi uses the resolved OAuth token");
	assert.equal(headers.get("chatgpt-account-id"), provider === "openai-codex" ? accountId : null);
}

function fallbackHit(providerKind: "exa" | "parallel"): StreamResult {
	return { providerKind, text: "", searchResults: [{ url: "https://example.test/fallback" }] };
}

async function recordedSearch(terminal?: "response.completed" | "response.done") {
	const events: { item?: unknown }[] = JSON.parse(await readFile(new URL("fixtures/openai-search.json", import.meta.url), "utf8"));
	const replayEvents = terminal ? [{
		type: terminal, response: { status: "completed", output: events.flatMap(({ item }) => item ? [item] : []) },
	}] : events;
	const replay = replayEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
	return () => new Response(replay, { headers: { "content-type": "text/event-stream" } });
}

async function checkRecordedSearch(t: TestContext, provider: OAuthProvider) {
	const replay = await recordedSearch();
	let authCalls = 0;
	let requests = 0;
	t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		assertRoute(provider, input, init);
		const payload = init?.body;
		const body = JSON.parse(new Headers(init?.headers).get("content-encoding") === "zstd" && payload instanceof Uint8Array
			? zstdDecompressSync(payload).toString("utf8") : String(payload));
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
		const modelRegistry = await oauthRegistry(path, provider, () => authCalls++);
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
}

for (const terminal of ["response.completed", "response.done"] as const) {
	test(`Codex collects citations and sources when only ${terminal} carries output`, async (t) => {
		const replay = await recordedSearch(terminal);
		t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			assertRoute("openai-codex", input, init);
			return replay();
		});
		await withConfigFile({}, async (path) => {
			const modelRegistry = await oauthRegistry(path, "openai-codex", () => undefined);
			const { openaiSearch } = await import("../src/providers/openai.ts");
			const result = await runSearch({ ...request, modelRegistry }, {
				transports: { openai: openaiSearch, exa: async () => assert.fail("terminal output was lost") },
			});
			assert.equal(result.providerKind, "openai");
			assert.deepEqual(result.searchResults?.[0], { url: article, title: "Example Domains", source: "openai" });
			assert.ok(result.sources?.some(({ url }) => url === "https://www.iana.org/domains/reserved"));
		});
	});
}

for (const { candidates, active, expected } of [
	{ candidates: ["alternate", modelId, "active"], active: "active", expected: "active" },
	{ candidates: ["alternate", modelId], active: "unavailable", expected: modelId },
	{ candidates: ["alternate"], active: "unavailable", expected: "alternate" },
]) {
	test(`OAuth model selection uses ${expected} with active model ${active}`, async (t) => {
		const replay = await recordedSearch();
		let requests = 0;
		t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			assertRoute("openai", input, init);
			assert.equal(JSON.parse(String(init?.body)).model, expected);
			requests++;
			return replay();
		});
		await withConfigFile({}, async (path) => {
			const registry = await oauthRegistry(path, "openai", () => undefined, expected);
			const template = registry.getAll().find((model) => model.provider === "openai" && model.api === "openai-responses");
			assert.ok(template);
			const modelRegistry = { ...registry, getAll: () => candidates.map((id) => ({ ...template, id })) };
			const { openaiSearch } = await import("../src/providers/openai.ts");
			const result = await runSearch({ ...request, modelId: active, modelRegistry }, {
				transports: { openai: openaiSearch, exa: async () => assert.fail("OAuth model was available") },
			});
			assert.equal(result.providerKind, "openai");
			assert.equal(requests, 1);
		});
	});
}

test("signed-out ChatGPT search falls back to Exa without sending a request", async (t) => {
	t.mock.method(globalThis, "fetch", async () => assert.fail("signed-out fallback must not touch the network"));
	const { openaiSearch } = await import("../src/providers/openai.ts");
	await withConfigFile({}, async (path) => {
		const registry = await oauthRegistry(path, "openai", () => assert.fail("non-OAuth credentials must not be resolved"));
		const result = await runSearch({ ...request, modelRegistry: { ...registry, isUsingOAuth: () => false } }, {
			transports: { openai: openaiSearch, exa: async () => fallbackHit("exa"), parallel: async () => assert.fail("Exa succeeded") },
		});
		assert.equal(result.providerKind, "exa");
		assert.match(result.warnings?.join("\n") ?? "", /openai failed \(missing_credentials\)/u);
	});
});

async function checkUsageLimit(t: TestContext, provider: OAuthProvider, status: number) {
	const calls: string[] = [];
	const error = { code: "usage_limit_reached", message: "Plan quota reached (private diagnostic)" };
	t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		assertRoute(provider, input, init);
		calls.push(provider);
		return status === 429 ? new Response(JSON.stringify({ error }), { status }) : new Response(
			`data: ${JSON.stringify({ type: "response.failed", response: { status: "failed", error } })}\n\n`,
			{ headers: { "content-type": "text/event-stream" } },
		);
	});
	await withConfigFile({}, async (path) => {
		const modelRegistry = await oauthRegistry(path, provider, () => undefined);
		const { openaiSearch } = await import("../src/providers/openai.ts");
		const result = await runSearch({ ...request, modelRegistry }, { transports: {
			openai: openaiSearch,
			exa: async () => { calls.push("exa"); throw providerError("network_error", "Exa offline"); },
			parallel: async () => { calls.push("parallel"); return fallbackHit("parallel"); },
		} });
		assert.deepEqual(calls, [provider, "exa", "parallel"]);
		assert.equal(result.providerKind, "parallel");
		assert.match(result.warnings?.join("\n") ?? "", /openai failed \(rate_limited\)/u);
		assert.doesNotMatch(JSON.stringify(result), /private diagnostic/u);
	});
}

function rejectStream(t: TestContext, registry: SearchRegistry, fail: () => Promise<never>): SearchRegistry {
	const stream = createAssistantMessageEventStream();
	t.mock.method(stream, "result", fail);
	return { ...registry, getProvider: (id) => {
		const provider = registry.getProvider(id);
		return provider && { ...provider, stream: () => stream };
	} };
}

for (const stage of ["credentials", "stream"] as const) {
	test(`unexpected ChatGPT ${stage} rejection is redacted and falls back`, async (t) => {
		t.mock.method(globalThis, "fetch", async () => assert.fail("offline fixture"));
		await withConfigFile({}, async (path) => {
			const registry = await oauthRegistry(path, "openai", () => undefined);
			const fail = async () => { throw new Error("sensitive fixture OAuth diagnostic"); };
			const modelRegistry = stage === "credentials" ? { ...registry, getApiKeyAndHeaders: fail } : rejectStream(t, registry, fail);
			const { openaiSearch } = await import("../src/providers/openai.ts");
			let exaCalls = 0;
			const result = await runSearch({ ...request, modelRegistry }, { transports: {
				openai: openaiSearch,
				exa: async () => { exaCalls++; throw providerError("network_error", "Exa offline"); },
				parallel: async () => fallbackHit("parallel"),
			} });
			assert.equal(exaCalls, 1);
			assert.equal(result.providerKind, "parallel");
			assert.match(result.warnings?.join("\n") ?? "", /openai failed \(tool_error\): ChatGPT search did not complete\./u);
			assert.doesNotMatch(JSON.stringify(result), /sensitive fixture OAuth diagnostic/u);
		});
	});
}

test("ChatGPT stream cancellation stays an abort without falling back", async (t) => {
	await withConfigFile({}, async (path) => {
		const registry = await oauthRegistry(path, "openai", () => undefined);
		const modelRegistry = rejectStream(t, registry, async () => { throw new DOMException("sensitive fixture cancellation", "AbortError"); });
		const { openaiSearch } = await import("../src/providers/openai.ts");
		await assert.rejects(runSearch({ ...request, modelRegistry }, { transports: {
			openai: openaiSearch,
			exa: async () => assert.fail("cancellation must not fall back"),
		} }), { code: "aborted", message: "ChatGPT search was aborted." });
	});
});

test("multi-source retrieval does not spend ChatGPT plan quota", async () => {
	const result = await runParallelSearch(request, { family: "web", transports: {
		openai: async () => assert.fail("ChatGPT search should not participate in multi-source ranking"),
		exa: async () => fallbackHit("exa"), parallel: async () => fallbackHit("parallel"),
	} });
	assert.deepEqual(result.providers, ["exa", "parallel"]);
});

async function checkRegisteredSearch(t: TestContext, provider: OAuthProvider) {
	const replay = await recordedSearch();
	const parallel = parallelHttp();
	let authCalls = 0;
	let openaiCalls = 0;
	t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		if (String(input) === PARALLEL_MCP_URL) return parallel.fetch(input, init);
		assertRoute(provider, input, init);
		openaiCalls++;
		return replay();
	});
	const tools: ToolDefinition<typeof SearchSchema, WebSearchDetails>[] = [];
	const pi = { on() {}, registerCommand() {}, registerTool: (tool: typeof tools[number]) => tools.push(tool) };
	const owner = `registered-${provider}-fixture`;
	t.after(() => { disableStoredCredentials(); evidenceStore.clear(owner); });
	await withConfigFile({ web: { provider: "parallel", fallback: [] } }, async (path) => {
		webSearchExtension(pi as unknown as ExtensionAPI);
		enableStoredCredentials(join(dirname(path), "auth.json"));
		const tool = tools.find(({ name }) => name === "search");
		assert.ok(tool?.outputSchema);
		const modelRegistry = await oauthRegistry(path, provider, () => authCalls++);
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
}

for (const provider of ["openai", "openai-codex"] as const) {
	test(`${provider} maps recorded streamed citations without classifier review`, (t) => checkRecordedSearch(t, provider));
	for (const status of [429, 200]) {
		test(`${provider} plan usage limit (${status}) falls back to Exa, then Parallel`, (t) => checkUsageLimit(t, provider, status));
	}
	test(`registered ${provider} search honors the opt-in and reads a cited hit ref offline`, (t) => checkRegisteredSearch(t, provider));
}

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
		const screen = panel.render(96);
		assert.match(screen.join("\n"), /ChatGPT plan search[\s\S]*Uses ChatGPT plan quota/u);
		assert.match(screen.map((line) => line.split("│")[1]).join("\n"), /── Search[\s\S]*› ChatGPT plan search[\s\S]*── Accounts/u);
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
