import assert from "node:assert/strict";
import test from "node:test";
import { BRAVE_CONTEXT_URL, braveSearch } from "../src/providers/brave.ts";
import { applyConfig } from "../src/providers/config.ts";
import { context7Search } from "../src/providers/context7.ts";
import type { FetchLike } from "../src/providers/http.ts";
import type { SearchRequest } from "../src/providers/index.ts";
import { clearRetrievalCache, reuseTransport } from "../src/providers/reuse.ts";
import { isProviderError } from "../src/providers/types.ts";

const search = (query: string, extra: Partial<SearchRequest> = {}): SearchRequest =>
	({ query, settings: applyConfig("fixture", {}), ...extra });

test("Brave LLM Context stores bounded cited evidence and maps freshness", async (t) => {
	process.env.BRAVE_API_KEY = "brave-fixture-key";
	t.after(() => { delete process.env.BRAVE_API_KEY; });
	const req = search("fixture", { filters: { recency: "week" } });
	const evidence = await braveSearch(req, { fetchImpl: async (raw, init) => {
		const url = new URL(raw);
		assert.equal(url.origin + url.pathname, BRAVE_CONTEXT_URL);
		assert.equal(url.searchParams.get("freshness"), "pw");
		assert.equal(url.searchParams.get("maximum_number_of_urls"), "8");
		assert.equal(url.searchParams.get("maximum_number_of_tokens"), "8192");
		assert.equal(init.headers?.["X-Subscription-Token"], "brave-fixture-key");
		return Response.json({ grounding: { generic: [
			{ title: "Documentation", url: "https://docs.example.com/guide", snippets: ["First passage.", "Second passage."] },
			{ title: "Notes", url: "https://example.com/notes", snippets: ["Notes."] },
		], map: [] }, sources: {
			"https://docs.example.com/guide": { title: "Documentation", hostname: "docs.example.com", age: [] },
			"https://example.com/notes": { title: "Notes", hostname: "example.com", age: [] },
		} });
	} });
	assert.deepEqual(evidence.searchResults?.map((hit) => hit.citedText), ["First passage.\n\nSecond passage.", "Notes."]);
	assert.deepEqual(evidence.sources?.map(({ url }) => url), ["https://docs.example.com/guide", "https://example.com/notes"]);
	assert.equal((await braveSearch(req, { fetchImpl: async () => Response.json({ grounding: { generic: [] } }) })).searchResults?.length, 0);
	await assert.rejects(braveSearch(req, { fetchImpl: async () => new Response("a".repeat(1_048_577)) }), (error) => isProviderError(error) && error.code === "parse_error");
	for (const [status, code] of [[403, "missing_credentials"], [402, "http_error"], [429, "rate_limited"]] as const) {
		await assert.rejects(braveSearch(req, { fetchImpl: async () => Response.json({ error: { detail: "brave-fixture-key" } }, { status, headers: { "Retry-After": "4" } }) }),
			(error) => isProviderError(error) && error.code === code && !error.message.includes("brave-fixture-key") && (status !== 429 || error.retryAfterMs === 4000));
	}
});

test("Context7 searches the full query, preserves version pins, and cites documentation", async (t) => {
	const old = process.env.CONTEXT7_API_KEY;
	delete process.env.CONTEXT7_API_KEY;
	t.after(() => {
		if (old === undefined) delete process.env.CONTEXT7_API_KEY; else process.env.CONTEXT7_API_KEY = old;
		clearRetrievalCache();
	});
	const requests: URL[] = [];
	const fetchImpl: FetchLike = async (raw, init) => {
		const url = new URL(raw);
		requests.push(url);
		assert.equal(url.origin, "https://context7.com");
		assert.equal(init.headers?.Authorization, process.env.CONTEXT7_API_KEY ? "Bearer fixture-context7-key" : undefined);
		if (url.pathname === "/api/v3/search") {
			assert.equal(url.searchParams.get("query"), "configure middleware in next.js");
			assert.equal(url.searchParams.get("type"), "json");
			assert.deepEqual([...url.searchParams.keys()], ["query", "type"]);
			// Reduced from a keyless response; both documentation indexes were returned.
			return Response.json({
				infoSnippets: [{ libraryId: "/vercel/next.js", content: "Proxy file convention", rank: 6 }],
				codeSnippets: [{
					libraryId: "/websites/nextjs",
					codeId: "https://nextjs.org/docs/messages/middleware-upgrade-guide",
					codeList: [{ code: "export function middleware() {}" }],
					rank: 1,
				}],
			});
		}
		assert.equal(url.pathname, "/api/v2/context");
		return Response.json({
			libraryId: url.searchParams.get("libraryId"),
			infoSnippets: [{ content: "Documentation", rank: 1 }],
			codeSnippets: [],
		});
	};
	const first = await context7Search(search("configure middleware in next.js"), { fetchImpl });
	assert.deepEqual(requests.map(({ pathname }) => pathname), ["/api/v3/search"]);
	assert.deepEqual(first.searchResults?.map((hit) => hit.url), [
		"https://nextjs.org/docs/messages/middleware-upgrade-guide",
	]);
	assert.deepEqual(first.warnings, [
		"Context7 used /websites/nextjs. Other matches: /vercel/next.js. Re-query with library:<id> to switch.",
	]);
	process.env.CONTEXT7_API_KEY = "fixture-context7-key";
	const pinned = await context7Search(search("routing", { library: "/vercel/next.js@v15" }), { fetchImpl });
	assert.deepEqual(requests.map(({ pathname }) => pathname), ["/api/v3/search", "/api/v2/context"]);
	assert.equal(requests.at(-1)?.searchParams.get("libraryId"), "/vercel/next.js@v15");
	assert.equal(pinned.searchResults?.[0]?.url, "https://context7.com/vercel/next.js@v15");
	assert.equal(pinned.warnings, undefined);
	const missing = await context7Search(search("Unknown"), { fetchImpl: async () => Response.json({ error: "no_documentation_found" }, { status: 404 }) });
	assert.deepEqual(missing.searchResults, []);
	await assert.rejects(context7Search(search("Unknown"), { fetchImpl: async () => new Response(null, { status: 404 }) }), /HTTP 404/);
	const substituted = await context7Search(search("v15 docs", { library: "/vercel/next.js@v15" }), {
		fetchImpl: async () => Response.json({ version: { requested: "v15", served: "v16", status: "unverified" }, infoSnippets: [], codeSnippets: [] }),
	});
	assert.match(substituted.warnings?.join() ?? "", /could not verify the requested version/);
	const throttled = search("routing", { library: "/vercel/next.js", reuseScope: "context7-throttled" });
	let calls = 0;
	const transport = (req: SearchRequest) => context7Search(req, { fetchImpl: async () => {
		calls++;
		return new Response(null, { status: 429, headers: { "Retry-After": "5" } });
	} });
	await assert.rejects(reuseTransport("context7", throttled, transport), /429/);
	await assert.rejects(reuseTransport("context7", throttled, transport), /cooling down/);
	assert.equal(calls, 1);
});

test("Context7 unpinned searches group by library and name two alternatives", async () => {
	const result = await context7Search(search("library hooks", { settings: applyConfig("fixture", { maxResults: 6 }) }), {
		fetchImpl: async (raw) => {
			assert.equal(new URL(raw).pathname, "/api/v3/search");
			return Response.json({
				infoSnippets: [
					{ libraryId: "/owner/a", content: "A later", rank: 4 },
					{ libraryId: "/owner/b", content: "B best", rank: 2 },
					{ libraryId: "/owner/c", content: "C best", rank: 3 },
					{ libraryId: "/owner/d", content: "D best", rank: 5 },
				],
				codeSnippets: [{ libraryId: "/owner/a", codeId: "https://docs.example/a", codeList: [{ code: "A best" }], rank: 1 }],
			});
		},
	});
	assert.deepEqual(result.searchResults?.map((hit) => hit.citedText), ["A best", "A later"]);
	assert.deepEqual(result.warnings, [
		"Context7 used /owner/a. Other matches: /owner/b, /owner/c. Re-query with library:<id> to switch.",
	]);
});

test("Context7 names the library it used when only one matched", async () => {
	const result = await context7Search(search("next middleware"), {
		fetchImpl: async () => Response.json({ infoSnippets: [
			{ libraryId: "/vercel/next.js", pageId: "https://nextjs.org/docs/middleware", content: "Middleware docs", rank: 1 },
		], codeSnippets: [] }),
	});
	assert.equal(result.searchResults?.[0]?.url, "https://nextjs.org/docs/middleware");
	assert.deepEqual(result.warnings, ["Context7 used /vercel/next.js."]);
});
