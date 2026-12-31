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
import { search, type SearchSchema } from "../src/search.ts";
import { WebSearchPanel, type PanelContext, type PanelRow } from "../src/ui/panel.ts";
import { withConfigFile } from "./fixtures/config.ts";
import { bindings, plainTheme, terminal } from "./fixtures/panel.ts";
import { parallelHttp } from "./fixtures/parallel-http.ts";

const query = "Find the official IANA Example Domains page and cite it.";
const article = "https://www.iana.org/help/example-domains";
const fixturePassage = "IANA’s official “Example Domains” page explains that `example.com` and `example.org` are reserved for use in documentation.";
const modelId = "gpt-6.2-sol";
const chatgptFirst = { web: { provider: "openai" as const, fallback: ["exa" as const, "parallel" as const] } };
const settings = applyConfig("fixture", chatgptFirst);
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

function eventStream(events: unknown[]) {
	const replay = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
	return () => new Response(replay, { headers: { "content-type": "text/event-stream" } });
}

async function recordedSearch(terminal?: "response.completed" | "response.done" | "response.incomplete") {
	const events: { item?: unknown }[] = JSON.parse(await readFile(new URL("fixtures/openai-search.json", import.meta.url), "utf8"));
	const partial = terminal === "response.incomplete";
	return eventStream(terminal ? [{
		type: terminal, response: {
			status: partial ? "incomplete" : "completed",
			...(partial ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
			output: events.flatMap(({ item }) => item ? [item] : []),
		},
	}] : events);
}

async function checkRecordedSearch(t: TestContext, provider: OAuthProvider) {
	const replay = await recordedSearch();
	let authCalls = 0;
	let requests = 0;
	let reviews = 0;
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
				reviewRelevance: async () => { reviews++; return {}; },
			});
			assert.equal(result.providerKind, "openai");
			assert.deepEqual(result.searchResults?.[0], { url: article, title: "Example Domains", source: "openai", citedText: fixturePassage });
			assert.equal(result.text, fixturePassage);
			assert.ok(result.searchResults?.some((hit) => hit.url === "https://www.iana.org/domains/reserved" && hit.noRef));
			assert.equal(result.searchResults?.filter((hit) => hit.url === article).length, 1);
			assert.deepEqual(result.sources?.[0], { url: article, title: "Example Domains" });
		}
		assert.equal(authCalls, 2);
		assert.equal(reviews, 2);
		assert.equal(requests, 2);
	});
}

for (const terminal of ["response.completed", "response.done", "response.incomplete"] as const) {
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
			assert.deepEqual(result.searchResults?.[0], { url: article, title: "Example Domains", source: "openai", citedText: fixturePassage });
			assert.ok(result.text.startsWith(fixturePassage));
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

test("signed-out ChatGPT is skipped like a provider without a key", async (t) => {
	t.mock.method(globalThis, "fetch", async () => assert.fail("signed-out fallback must not touch the network"));
	const { openaiSearch } = await import("../src/providers/openai.ts");
	await withConfigFile({}, async (path) => {
		const registry = await oauthRegistry(path, "openai", () => assert.fail("non-OAuth credentials must not be resolved"));
		const result = await runSearch({ ...request, modelRegistry: { ...registry, isUsingOAuth: () => false } }, {
			transports: { openai: openaiSearch, exa: async () => fallbackHit("exa"), parallel: async () => assert.fail("Exa succeeded") },
		});
		assert.equal(result.providerKind, "exa");
		assert.equal(result.warnings, undefined);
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

async function checkHttpFailure(t: TestContext, provider: OAuthProvider, status: number) {
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		assertRoute(provider, input, init);
		calls.push(provider);
		return Response.json({ error: { message: "private HTTP diagnostic" } }, { status });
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
		const warning = status === 401 || status === 403
			? "openai failed (missing_credentials): ChatGPT search needs a Pi OAuth login."
			: `openai failed (http_error): ChatGPT search failed with status ${status}.`;
		assert.ok(result.warnings?.includes(warning));
		assert.doesNotMatch(JSON.stringify(result), /private HTTP diagnostic/u);
	});
}

test("unexpected ChatGPT failures at the routing boundary fall back without exposing diagnostics", async () => {
	const result = await runSearch(request, { availability: { openai: true, exa: true }, transports: {
		openai: async () => { throw providerError("http_error", "private unexpected diagnostic", { status: 418 }); },
		exa: async () => fallbackHit("exa"),
	} });
	assert.equal(result.providerKind, "exa");
	assert.ok(result.warnings?.includes("openai failed (tool_error): ChatGPT search did not complete."));
	assert.doesNotMatch(JSON.stringify(result), /private unexpected diagnostic/u);
});

function citation(url: string, start: number, end: number) {
	return { type: "url_citation", url, title: "Source", start_index: start, end_index: end };
}

function citedAnswer(text: string, annotations: ReturnType<typeof citation>[], terminal = annotations) {
	const item = (cites: typeof annotations) => ({ type: "message", id: "msg_fixture", status: "completed", role: "assistant", content: [{
		type: "output_text", text, annotations: cites,
	}] });
	return eventStream([
		{ type: "response.output_item.done", output_index: 0, item: item(annotations) },
		{ type: "response.completed", response: { status: "completed", output: [item(terminal)] } },
	]);
}

for (const scenario of ["separate claims", "overlapping span", "terminal annotations", "shared claim", "mixed marker"] as const) {
	test(`domain-filtered ChatGPT preview and ref exclude the next blocked claim (${scenario})`, async (t) => {
		const allowed = "https://a.com";
		const rejected = "https://b.com";
		const first = "🧭 Allowed claim.";
		const one = `[a.com](${allowed})`;
		const two = `[b.com](${rejected})`;
		const text = `${first} (${one}) ${scenario === "shared claim" ? "" : "Blocked claim. "}(${two})`;
		const marks = [citation(allowed, text.indexOf(one), text.indexOf(one) + one.length), citation(rejected, text.indexOf(two), text.length - 1)];
		const broad = citation(allowed, text.indexOf(one), text.indexOf(`(${two})`));
		const replay = scenario === "terminal annotations" ? citedAnswer(text, [broad], marks)
			: citedAnswer(text, scenario === "overlapping span" ? [...marks, broad]
				: scenario === "mixed marker" ? [...marks, { ...broad, end_index: text.length }] : marks);
		t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			assertRoute("openai", input, init);
			return replay();
		});
		const owner = `filtered-chatgpt-${scenario}`;
		t.after(() => evidenceStore.clear(owner));
		await withConfigFile(chatgptFirst, async (path) => {
			const modelRegistry = await oauthRegistry(path, "openai", () => undefined);
			const ctx = { modelRegistry, sessionManager: { getSessionId: () => owner } } as unknown as Parameters<typeof search>[4];
			const preview = await search("preview", { query, domains: ["a.com", "-b.com"] }, undefined, undefined, ctx);
			assert.equal(preview.details.provider, "openai");
			const hit = preview.details.searchResults?.[0];
			assert.equal(hit?.url, allowed);
			assert.doesNotMatch(JSON.stringify(preview), /Blocked claim|b\.com/u);
			if (scenario === "mixed marker") {
				assert.equal(hit?.ref, undefined);
				assert.equal(preview.details.resultId, undefined);
				return;
			}
			assert.ok(hit?.ref);
			assert.equal(hit.citedText, first);
			const read = await search("read", { ref: hit.ref }, undefined, undefined, ctx);
			assert.equal(read.isError, false);
			assert.equal(read.details.searchResults?.[0].citedText, first);
			assert.doesNotMatch(JSON.stringify(read), /Blocked claim|b\.com/u);
		});
	});
}

test("ChatGPT merges marker ranges and rejects earlier paragraphs and linked claims", async (t) => {
	const allowed = "https://a.com";
	const first = "Alpha 😀 bravo charlie delta.";
	const second = "Distinct next claim.";
	const marker = `[😀 source](${allowed})`;
	const linked = "https://a.com/linked", bare = "https://a.com/bare";
	const linkedMarker = `[linked](${linked})`, bareMarker = `[bare](${bare})`;
	const text = `🚀 Intro.\r\n \r\n${first} ${marker}\n\n${second} ( ${marker} )\n\n${first} (${marker})` +
		`\n\nA [Markdown link](/relative). (${linkedMarker})\n\nA bare URL: https://a.com/details. (${bareMarker})`;
	const start = text.indexOf(marker), end = start + marker.length;
	const cite = (url: string, value: string, index = text.indexOf(value)) => citation(url, index, index + value.length);
	const next = text.indexOf(marker, end);
	const replay = citedAnswer(text, [citation(allowed, start, start + 12), citation(allowed, start + 1, start + 8),
		citation(allowed, start + 8, end), cite(allowed, marker, next), cite(allowed, marker, text.lastIndexOf(marker)),
		cite(linked, linkedMarker), cite(bare, bareMarker),
	]);
	t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		assertRoute("openai", input, init);
		return replay();
	});
	await withConfigFile({}, async (path) => {
		const modelRegistry = await oauthRegistry(path, "openai", () => undefined);
		const { openaiSearch } = await import("../src/providers/openai.ts");
		const result = await runSearch({ ...request, modelRegistry, filters: { domains: ["a.com"] } }, { transports: { openai: openaiSearch } });
		const passage = `${first}\n\n${second}`;
		assert.equal(result.text, passage);
		assert.deepEqual(result.searchResults, [
			{ url: allowed, source: "openai", title: "Source", citedText: passage },
			{ url: linked, source: "openai", title: "Source", noRef: true },
			{ url: bare, source: "openai", title: "Source", noRef: true },
		]);
	});
});

test("malformed blocked citations and Markdown references cannot produce an allowed passage ref", async (t) => {
	const allowed = "https://a.com", blocked = "https://b.com", marker = `([a.com](${allowed}))`;
	const malformed = `🚫 Blocked claim. Allowed claim. ${marker}`;
	const reference = `Blocked claim [b]. Allowed claim. ${marker}\n\n[b]: ${blocked}`;
	const definition = `[b]: /somewhere\nAllowed claim. ${marker}`;
	const valid = (text: string) => citation(allowed, text.indexOf(marker), text.indexOf(marker) + marker.length);
	const invalid = [[-1, 4], [0, malformed.length + 1], [5, 4], [2, 2], [2.5, 9], [1, 5], [0, 1]];
	const replies = [...invalid.map(([start, end]) => citedAnswer(malformed, [citation(blocked, start, end), valid(malformed)])),
		citedAnswer(reference, [valid(reference)]),
		citedAnswer(definition, [valid(definition)]),
	];
	const count = replies.length;
	t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		assertRoute("openai", input, init);
		const replay = replies.shift();
		assert.ok(replay);
		return replay();
	});
	const owner = "chatgpt-ambiguous-ref";
	t.after(() => evidenceStore.clear(owner));
	await withConfigFile(chatgptFirst, async (path) => {
		const modelRegistry = await oauthRegistry(path, "openai", () => undefined);
		const ctx = { modelRegistry, sessionManager: { getSessionId: () => owner } } as unknown as Parameters<typeof search>[4];
		for (let i = 0; i < count; i++) {
			const preview = await search("preview", { query, domains: ["a.com", "-b.com"] }, undefined, undefined, ctx);
			assert.equal(preview.details.provider, "openai");
			const hit = preview.details.searchResults?.[0];
			assert.equal(hit?.url, allowed);
			assert.doesNotMatch(JSON.stringify(preview), /Blocked claim|b\.com|somewhere/u);
			assert.equal(hit?.ref, undefined);
			assert.equal(preview.details.resultId, undefined);
		}
		assert.equal(replies.length, 0);
	});
});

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

test("ChatGPT batch refs index only passages even when link-only hits are interleaved", async () => {
	const owner = "chatgpt-batch-ref-fixture";
	const ctx = { sessionManager: { getSessionId: () => owner } } as unknown as Parameters<typeof search>[4];
	try {
		await withConfigFile(chatgptFirst, async () => {
			const result = await search("batch", { query: ["first", "second"] }, undefined, undefined, ctx, { availability: { openai: true }, transports: {
				openai: async ({ query }) => ({ providerKind: "openai", text: "", searchResults: [
					{ url: `https://iana.org/${query}`, source: "openai", citedText: `Passage for ${query}.` },
					{ url: `https://iana.org/${query}/related`, source: "openai", noRef: true },
				] }),
			} });
			assert.equal(result.isError, false);
			const { resultId, searchResults, storedCount } = result.details;
			assert.ok(resultId);
			assert.equal(storedCount, 2);
			assert.deepEqual(searchResults?.map(({ ref }) => ref), [`${resultId}:1`, undefined, `${resultId}:2`, undefined]);
			const read = await search("read", { ref: `${resultId}:2`, find: "second" }, undefined, undefined, ctx);
			assert.equal(read.isError, false);
			assert.equal(read.details.searchResults?.[0].citedText, "Passage for second.");
		});
	} finally { evidenceStore.clear(owner); }
});

test("multi-source uses ChatGPT only when it is a chosen provider", async () => {
	const run = (chosen: typeof settings) => runParallelSearch({ query, settings: chosen }, { family: "web",
		availability: { openai: true, exa: true, parallel: true }, transports: {
			openai: async () => ({ ...fallbackHit("exa"), providerKind: "openai" }),
			exa: async () => fallbackHit("exa"), parallel: async () => fallbackHit("parallel"),
		} });
	assert.deepEqual((await run(settings)).providers, ["openai", "exa"]);
	assert.deepEqual((await run(applyConfig("fixture", {}))).providers, ["exa", "parallel"]);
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

		await saveSearchSetting({ kind: "promote", family: "web", provider: "openai" });
		const found = await execute("chatgpt", { query, domains: ["iana.org"], recency: "week" });
		assert.equal(found.isError, false, JSON.stringify(found.structuredContent));
		assert.ok(Check(tool.outputSchema, found.structuredContent));
		assert.equal(found.details.provider, "openai");
		assert.ok(found.details.grounded);
		assert.deepEqual(found.details.sources?.[0], { url: article, title: "Example Domains" });
		const supplemental = found.details.searchResults?.find(({ url }) => url === "https://www.iana.org/domains/reserved");
		assert.ok(supplemental);
		assert.equal(supplemental.ref, undefined);
		const hit = found.details.searchResults?.[0];
		assert.equal(hit?.url, article);
		assert.equal(hit.title, "Example Domains");
		assert.ok(hit.ref);
		assert.equal(found.details.storedCount, 1);
		const answer = found.content[0];
		assert.ok(answer?.type === "text" && answer.text.startsWith(fixturePassage));
		assert.match(answer.text, /ChatGPT search cannot apply recency "week"\./u);
		assert.deepEqual([authCalls, openaiCalls, parallel.calls.length], [1, 1, 1]);

		const read = await execute("read", { ref: hit.ref });
		assert.equal(read.isError, false);
		assert.ok(Check(tool.outputSchema, read.structuredContent));
		assert.equal(read.details.provider, "openai");
		assert.equal(read.details.ref, hit.ref);
		assert.equal(read.details.searchResults?.[0].url, article);
		assert.equal(read.details.searchResults?.[0].title, hit.title);
		assert.equal(read.details.searchResults?.[0].citedText, fixturePassage);
		const foundInRef = await execute("find", { ref: hit.ref, find: "reserved for use" });
		assert.equal(foundInRef.isError, false);
		assert.equal(foundInRef.details.passage?.matches, 1);
		assert.match(foundInRef.details.searchResults?.[0].citedText ?? "", /reserved for use/u);
		const listing = await execute("list", { ref: found.details.resultId! });
		assert.deepEqual(listing.details.searchResults?.map(({ ref }) => ref), [hit.ref]);
		assert.deepEqual([authCalls, openaiCalls, parallel.calls.length], [1, 1, 1]);

		await saveSearchSetting({ kind: "promote", family: "web", provider: "parallel" });
		const off = await execute("off", { query });
		assert.deepEqual(off.details.searchResults?.map(({ url }) => url), before.details.searchResults?.map(({ url }) => url));
		assert.equal(off.details.provider, "parallel");
		assert.deepEqual([authCalls, openaiCalls, parallel.calls.length], [1, 1, 2]);
	});
}

for (const provider of ["openai", "openai-codex"] as const) {
	test(`${provider} maps recorded streamed citations and gets the same relevance review as other providers`, (t) => checkRecordedSearch(t, provider));
	for (const status of [429, 200]) {
		test(`${provider} plan usage limit (${status}) falls back to Exa, then Parallel`, (t) => checkUsageLimit(t, provider, status));
	}
	for (const status of [400, 401, 403, 404, 422, 500]) {
		test(`${provider} HTTP ${status} falls back to Exa, then Parallel`, (t) => checkHttpFailure(t, provider, status));
	}
	test(`registered ${provider} search honors the opt-in and reads a cited hit ref offline`, (t) => checkRegisteredSearch(t, provider));
}

test("ChatGPT is chosen, ordered and listed like every other web provider", () => withConfigFile({}, async (path) => {
	const model = { provider: "openai", api: "openai-responses" };
	const make = async (row: PanelRow, loggedIn = true) => new WebSearchPanel(await resolveSettings(path), row, terminal, () => plainTheme, bindings(),
		{ modelRegistry: { getAll: () => [model], isUsingOAuth: () => loggedIn } } as unknown as PanelContext, () => {});
	const screen = (panel: WebSearchPanel) => panel.render(96).join("\n");
	const pick = async (row: PanelRow) => {
		const panel = await make(row);
		await panel.options().find(({ id }) => id === "openai")!.run();
		panel.finish();
		return JSON.parse(await readFile(path, "utf8")).web;
	};
	assert.deepEqual(await pick("fallback"), { fallback: ["parallel", "openai"] });
	assert.deepEqual(await pick("web"), { provider: "openai", fallback: ["parallel", "exa"] });

	const web = await make("web");
	assert.match(screen(web), /── Needs an account[\s\S]*ChatGPT\s+Connected/u);
	assert.doesNotMatch(screen(web), /Skipped until/u);
	assert.match(screen(await make("web", false)), /ChatGPT\s+Not logged in[\s\S]*Skipped until you log in/u);
	assert.match(screen(await make("openai")), /› ChatGPT[\s\S]*● Connected|● Connected[\s\S]*› ChatGPT/u);
	assert.match(screen(await make("openai", false)), /Not logged in[\s\S]*\/login openai/u);
}));

test("ChatGPT stays unused until it is chosen", async () => {
	const legacy = { web: { provider: "parallel", fallback: ["exa"] }, research: { enabled: false }, maxResults: 3 };
	await withConfigFile(legacy, async (path) => {
		assert.deepEqual(await readWebSearchConfig(path), { status: "ok", path, config: legacy });
		const resolved = await resolveSettings(path);
		assert.ok(!("error" in resolved));
		const result = await runSearch({ ...request, settings: resolved }, { transports: {
			openai: async () => assert.fail("ChatGPT was not chosen"),
			parallel: async () => fallbackHit("parallel"),
		} });
		assert.equal(result.providerKind, "parallel");
		await saveSearchSetting({ kind: "set", field: "maxResults", value: 5 });
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...legacy, maxResults: 5 });
	});
});
