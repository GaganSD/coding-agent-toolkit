import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { search } from "../src/search.ts";
import { MAX_QUERY_CHARS } from "../src/providers/config.ts";
import { MAX_DOMAINS } from "../src/providers/filters.ts";
import type { RunSearchOptions } from "../src/providers/index.ts";
import { withConfigFile } from "./fixtures/config.ts";

const ctx = {} as ExtensionContext;
const url = "https://example.com";

const invalidFields: Array<[Record<string, unknown>, string]> = [
	[{ query: [] }, 'query accepts 1 to 3 strings. Example: {"query":"weather forecast"}'],
	[{ query: ["one", "two", "three", "four"] }, 'query accepts 1 to 3 strings. Example: {"query":"weather forecast"}'],
	[{ query: ["one", 2] }, 'query must be a string or an array of strings. Example: {"query":"weather forecast"}'],
	[{ query: "  " }, 'query must not be blank. Example: {"query":"weather forecast"}'],
	[{ query: "q".repeat(MAX_QUERY_CHARS + 1) }, `query accepts at most ${MAX_QUERY_CHARS} characters per string. Example: {"query":"weather forecast"}`],
	[{ query: "one", scope: "all" }, 'scope must be web, code, or both. Example: {"query":"weather forecast","scope":"web"}'],
	[{ query: "one", effort: "high" }, 'effort must be fast or thorough. Example: {"query":"weather forecast","effort":"fast"}'],
	[{ query: "one", recency: "recent" }, 'recency must be day, week, month, or year. Example: {"query":"weather forecast","recency":"week"}'],
	[{ query: "one", domains: "example.com" }, `domains must be an array of at most ${MAX_DOMAINS} hostnames. Example: {"query":"weather forecast","domains":["example.com","-blog.example.com"]}`],
	[{ query: "one", domains: Array(MAX_DOMAINS + 1).fill("example.com") }, `domains must be an array of at most ${MAX_DOMAINS} hostnames. Example: {"query":"weather forecast","domains":["example.com","-blog.example.com"]}`],
	[{ query: "one", domains: [url] }, `domains must contain hostnames, optionally prefixed with '-'. Example: {"query":"weather forecast","domains":["example.com","-blog.example.com"]}`],
	[{ urls: url }, 'urls must be an array of HTTP(S) URL strings. Example: {"urls":["https://example.com"]}'],
	[{ urls: [] }, 'urls must contain at least one URL. Example: {"urls":["https://example.com"]}'],
	[{ urls: [url, 42] }, 'urls must contain strings. Example: {"urls":["https://example.com"]}'],
	[{ urls: Array(21).fill(url) }, 'urls accepts at most 20 URLs. Example: {"urls":["https://example.com"]}'],
	[{ query: "one", find: "needle" }, 'find requires ref. Remove find or use a saved ref. Example: {"ref":"abc123:1","find":"keyword"}'],
	[{ urls: [url], cursor: "next" }, 'cursor requires ref. Remove cursor or use a saved ref. Example: {"ref":"abc123:1","cursor":"pageToken"}'],
	[{ ref: "   " }, 'ref must not be blank. Copy a saved ref. Example: {"ref":"abc123:1"}'],
	[{ ref: 42 }, 'ref must be a string of 1 to 200 characters. Example: {"ref":"abc123:1"}'],
	[{ ref: "r".repeat(201) }, 'ref must be a string of 1 to 200 characters. Example: {"ref":"abc123:1"}'],
	[{ ref: "abc123:1", find: "" }, 'find must be a string of 1 to 200 characters. Example: {"ref":"abc123:1","find":"keyword"}'],
	[{ ref: "abc123:1", cursor: "p".repeat(201) }, 'cursor must be a string of 1 to 200 characters. Example: {"ref":"abc123:1","cursor":"pageToken"}'],
	[{ ref: "abc123:1", effort: "thorough" }, 'ref does not accept effort. Remove effort. Example: {"ref":"abc123:1"}'],
];

function offlineOptions() {
	let calls = 0;
	const unexpected = async () => { calls++; throw new Error("Invalid arguments reached retrieval"); };
	const options: RunSearchOptions = { availability: { exa: true, grep: true }, transports: { exa: unexpected, grep: unexpected }, readUrls: unexpected };
	return { options, assertOffline: () => assert.equal(calls, 0) };
}

async function reject(args: Record<string, unknown>, options?: RunSearchOptions, code = "invalid_input") {
	const original = structuredClone(args);
	const result = await search("validation", args, undefined, undefined, ctx, options);
	assert.equal(result.isError, true, JSON.stringify(args));
	assert.equal(result.details.error?.code, code);
	assert.deepEqual(result.details.rawArgs, original);
	assert.deepEqual(args, original, "validation must not rewrite the arguments");
	assert.doesNotMatch(JSON.stringify(result.structuredContent), /"rawArgs":/u, "raw arguments are details only");
	return result.details.error?.message ?? "";
}

test("invalid search fields explain the fix with an example call", async () => {
	const { options, assertOffline } = offlineOptions();
	for (const [args, message] of invalidFields) {
		assert.equal(await reject(args, options), `search failed (invalid_input): ${message}`);
	}
	assertOffline();
});

test("unknown parameters suggest spellings without accepting aliases", () => withConfigFile({}, async () => {
	const { options, assertOffline } = offlineOptions();
	const aliases = [
		[{ url }, 'Unknown parameter "url". Use "urls" (array of strings): {"urls":["https://example.com"]}'],
		[{ queries: ["one"] }, 'Unknown parameter "queries". Use "query" (string or array of strings): {"query":"weather forecast"}'],
		[{ q: "one" }, 'Unknown parameter "q". Use "query" (string or array of strings): {"query":"weather forecast"}'],
		[{ result_id: "old" }, 'Unknown parameter "result_id". Use "ref": {"ref":"abc123:1"}'],
		[{ query: "one", limit: 5 }, 'Unknown parameter "limit". Remove it. Example: {"query":"weather forecast"}'],
		[{ urls: [url], url }, 'Unknown parameter "url". Use "urls" (array of strings): {"urls":["https://example.com"]}'],
		[{ query: "test", url }, 'Unknown parameter "url". Remove it, or use only "urls" (array of strings): {"urls":["https://example.com"]}'],
		[{ urls: [url], domain: "example.com" }, 'Unknown parameter "domain". Remove it: "domains" is not valid with "urls". Example: {"urls":["https://example.com"]}'],
		[{ ref: "abc123:1", hostnames: ["example.com"] }, 'Unknown parameter "hostnames". Remove it: "domains" is not valid with "ref". Example: {"ref":"abc123:1"}'],
		[{ ref: "abc123:1", Recency: "week" }, 'Unknown parameter "Recency". Remove it: "recency" is not valid with "ref". Example: {"ref":"abc123:1"}'],
		[{ query: "test", Find: "word" }, 'Unknown parameter "Find". Remove it: "find" is not valid with "query". Example: {"query":"weather forecast"}'],
		[{ ref: "abc123:1", Effort: "fast" }, 'Unknown parameter "Effort". Remove it: "effort" is not valid with "ref". Example: {"ref":"abc123:1"}'],
		[{ query: "test", domain: "example.com" }, 'Unknown parameter "domain". Use "domains" (array of strings): {"query":"weather forecast","domains":["example.com","-blog.example.com"]}'],
	] as const;
	for (const [args, hint] of aliases) {
		assert.ok((await reject(args, options)).includes(hint));
	}
	assertOffline();
}));

test("selector errors list only the selectors that were actually sent", async () => {
	assert.equal(await reject({}), 'search failed (invalid_input): Use exactly one of query, urls, or ref. Sent: none. Example: {"query":"weather forecast"}');
	assert.equal(await reject({ ref: "abc123:1", urls: [url] }), 'search failed (invalid_input): Use exactly one of query, urls, or ref. Sent: urls, ref. Example: {"urls":["https://example.com"]}');
	assert.match(await reject({ query: "one", urls: [url], ref: "abc123:1" }), /Sent: query, urls, ref\./u);
});

test("selector errors also report incompatible scope and effort", async () => {
	const message = await reject({ query: "a", urls: [url], scope: "both", effort: "fast" });
	assert.match(message, /Sent: query, urls\./u);
	assert.match(message, /scope "both" always uses thorough effort/u);
	assert.match(message, /urls accept only web scope/u);
});

test("one error includes unknown names, conflicting selectors and every malformed field", async () => {
	const { options, assertOffline } = offlineOptions();
	const args = {
		url: "value Kept Only In Raw Details",
		limit: 7,
		query: [false],
		urls: [],
		ref: " ",
		scope: "all",
		effort: "high",
		recency: "recent",
		domains: [url],
		find: "",
		cursor: "p".repeat(201),
	};
	const message = await reject(args, options);
	for (const hint of [
		'Unknown parameter "url". Remove it, or use only "urls"', 'Unknown parameter "limit". Remove it',
		"Sent: query, urls, ref.",
		"query must be a string or an array", "urls must contain at least one URL",
		"ref must not be blank", "scope must be web", "effort must be fast",
		"recency must be day", "domains must contain hostnames",
		"find must be a string", "cursor must be a string",
		"ref does not accept scope", "ref does not accept effort",
	]) assert.ok(message.includes(hint), `Missing ${hint} in ${message}`);
	assert.doesNotMatch(message, /Kept Only In Raw Details|\[Truncated\]/u);
	assertOffline();
});

test("scope conflicts keep their code and name both filters", async () => {
	assert.equal(
		await reject({ urls: [url], domains: ["example.com"], recency: "week", scope: "code" }, undefined, "scope_conflict"),
		"search failed (scope_conflict): recency requires query and web scope. domains requires query and web scope. urls accept only web scope.",
	);
});

test("runner rejections include HTTP(S) and library query examples plus the original arguments", () => withConfigFile({}, async () => {
	const { options, assertOffline } = offlineOptions();
	assert.equal(
		await reject({ urls: ["  ", "ftp://example.com"] }, options),
		'search failed (invalid_input): urls must contain at least one valid HTTP(S) URL. Example: {"urls":["https://example.com"]}',
	);
	assert.equal(
		await reject({ scope: "code", query: " library:/facebook/react " }, options),
		'search failed (invalid_input): query with library: requires search terms. Example: {"scope":"code","query":"useEffect library:/facebook/react"}',
	);
	assertOffline();
}));
