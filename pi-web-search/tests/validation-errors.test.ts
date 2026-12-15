import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SEARCH_EFFORTS, SEARCH_SCOPES, search, type SearchInput } from "../src/search.ts";
import { validateRefArgs } from "../src/search_read.ts";
import { evidenceStore } from "../src/evidence.ts";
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
	[{ query: "a", scope: "both", effort: "high" }, 'effort must be fast or thorough. Example: {"query":"weather forecast","scope":"both","effort":"thorough"}'],
	[{ urls: [url], scope: "all" }, 'scope must be web, code, or both. Example: {"urls":["https://example.com"],"scope":"web"} urls accept only web scope.'],
	[{ query: "one", scope: "code", domains: "react.dev" }, 'domains must be an array of at most 10 hostnames. Retry with: {"query":"weather forecast","domains":["example.com","-blog.example.com"]} domains requires query and web scope.'],
	[{ query: "one", recency: "recent" }, 'recency must be day, week, month, or year. Example: {"query":"weather forecast","recency":"week"}'],
	[{ query: "one", domains: "example.com" }, `domains must be an array of at most ${MAX_DOMAINS} hostnames. Example: {"query":"weather forecast","domains":["example.com","-blog.example.com"]}`],
	[{ query: "one", domains: Array(MAX_DOMAINS + 1).fill("example.com") }, `domains must be an array of at most ${MAX_DOMAINS} hostnames. Example: {"query":"weather forecast","domains":["example.com","-blog.example.com"]}`],
	[{ query: "one", domains: [url] }, `domains must contain hostnames, optionally prefixed with '-'. Example: {"query":"weather forecast","domains":["example.com","-blog.example.com"]}`],
	[{ urls: url }, 'urls must be an array of HTTP(S) URL strings. Example: {"urls":["https://example.com"]}'],
	[{ urls: [] }, 'urls must contain at least one URL. Example: {"urls":["https://example.com"]}'],
	[{ urls: [url, 42] }, 'urls must contain strings. Example: {"urls":["https://example.com"]}'],
	[{ urls: Array(21).fill(url) }, 'urls accepts at most 20 URLs. Example: {"urls":["https://example.com"]}'],
	[{ query: "one", find: "needle" }, 'find requires ref. Remove find or use a saved ref. Retry with: {"ref":"abc123:1","find":"keyword"}'],
	[{ urls: [url], cursor: "next" }, 'cursor requires ref. Remove cursor or use a saved ref. Retry with: {"ref":"abc123:1","cursor":"pageToken"}'],
	[{ ref: "abc123", find: "" }, 'find must be a string of 1 to 200 characters. Retry with: {"ref":"abc123:1","find":"keyword"}'],
	[{ ref: "   " }, 'ref must not be blank. Copy a saved ref. Example: {"ref":"abc123:1"}'],
	[{ ref: 42 }, 'ref must be a string of 1 to 200 characters. Example: {"ref":"abc123:1"}'],
	[{ ref: "r".repeat(201) }, 'ref must be a string of 1 to 200 characters. Example: {"ref":"abc123:1"}'],
	[{ ref: "abc123:1", find: "" }, 'find must be a string of 1 to 200 characters. Example: {"ref":"abc123:1","find":"keyword"}'],
	[{ ref: "abc123:1", cursor: "p".repeat(201) }, 'cursor must be a string of 1 to 200 characters. Example: {"ref":"abc123:1","cursor":"pageToken"}'],
	[{ ref: "abc123:1", effort: "thorough" }, 'ref does not accept effort. Remove effort. Retry with: {"ref":"abc123:1"}'],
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

async function assertValidRetry(args: SearchInput, context: string, options: RunSearchOptions) {
	// Stop before retrieval, but also check the pure ref rules normally run after the abort check.
	if (args.ref !== undefined) {
		const { error } = validateRefArgs({ ref: args.ref, find: args.find, cursor: args.cursor });
		assert.equal(error?.message, undefined, context);
	}
	const result = await search("retry", args, AbortSignal.abort(), undefined, ctx, options);
	assert.equal(result.details.error?.code, "aborted", `${context}: ${result.details.error?.message}`);
}

test("invalid search fields explain the fix with an example that passes validation", () => withConfigFile({}, async () => {
	const { options, assertOffline } = offlineOptions();
	for (const [args, expected] of invalidFields) {
		const message = await reject(args, options);
		const context = `${JSON.stringify(args)} → ${message}`;
		assert.equal(message, `search failed (invalid_input): ${expected}`);
		const hint = /(Example|Retry with): (\{[^{}]+\})/u.exec(message);
		assert.ok(hint, context);
		const example = JSON.parse(hint[2]) as Record<string, unknown>;
		await assertValidRetry(example, context, options);
		if (hint[1] === "Example") {
			const [field] = expected.split(" ");
			await assertValidRetry({ ...args, [field]: example[field] }, context, options);
		}
	}
	assertOffline();
}));

test("unknown parameters suggest spellings without accepting aliases", () => withConfigFile({}, async () => {
	const { options, assertOffline } = offlineOptions();
	const aliases = [
		[{ url }, 'Unknown parameter "url". Use "urls" (array of strings): {"urls":["https://example.com"]}'],
		[{ queries: ["one"] }, 'Unknown parameter "queries". Use "query" (string or array of strings): {"query":"weather forecast"}'],
		[{ q: "one" }, 'Unknown parameter "q". Use "query" (string or array of strings): {"query":"weather forecast"}'],
		[{ result_id: "old" }, 'Unknown parameter "result_id". Use "ref": {"ref":"abc123:1"}'],
		[{ query: "one", limit: 5 }, 'Unknown parameter "limit". Remove it. Example: {"query":"weather forecast"}'],
		[{ urls: [url], url }, 'Unknown parameter "url". Remove it. Example: {"urls":["https://example.com"]}'],
		[{ query: "test", url }, 'Unknown parameter "url". Remove it. Example: {"query":"weather forecast"}'],
		[{ urls: [url], domain: "example.com" }, 'Unknown parameter "domain". Remove it. Example: {"urls":["https://example.com"]}'],
		[{ ref: "abc123:1", hostnames: ["example.com"] }, 'Unknown parameter "hostnames". Remove it. Example: {"ref":"abc123:1"}'],
		[{ query: "useEffect", scope: "code", domain: "react.dev" }, 'Unknown parameter "domain". Remove it. Example: {"query":"weather forecast","scope":"code"}'],
		[{ query: "test", scope: "both", Effort: "fast" }, 'Unknown parameter "Effort". Use "effort": {"query":"weather forecast","scope":"both","effort":"thorough"}'],
		[{ query: "test", domain: "example.com" }, 'Unknown parameter "domain". Use "domains" (array of strings): {"query":"weather forecast","domains":["example.com","-blog.example.com"]}'],
	] as const;
	for (const [args, hint] of aliases) {
		assert.ok((await reject(args, options)).includes(hint));
	}
	assertOffline();
}));

test("alias hints yield valid retries across selectors, scopes and efforts", () => withConfigFile({}, async () => {
	const aliases = [
		["query", "useEffect", ["q", "queries", "searchQuery", "QUERY"]],
		["urls", url, ["url", "uri", "uris", "URLS"]],
		["ref", "abc123:1", ["reference", "resultId", "result_ref", "refs", "REF"]],
		["domains", "react.dev", ["domain", "hostnames", "DOMAINS"]],
		["recency", "week", ["Recency"]],
		["scope", "code", ["Scope"]],
		["effort", "fast", ["Effort"]],
		["find", "useEffect", ["Find"]],
		["cursor", "pageToken", ["Cursor"]],
	] as const;
	const selectors = [
		{}, { query: "useEffect" }, { urls: [url] }, { ref: "abc123:1" },
		{ ref: "abc123:1", find: "text" }, { ref: "abc123:1", cursor: "token" }, { ref: "abc123" }, { ref: "abc123:0" },
	];
	const { options, assertOffline } = offlineOptions();
	for (const [field, value, spellings] of aliases) {
		for (const alias of spellings) for (const selector of selectors) {
			for (const scope of [undefined, ...SEARCH_SCOPES]) for (const effort of [undefined, ...SEARCH_EFFORTS]) {
				const base = { ...selector, ...(scope === undefined ? {} : { scope }), ...(effort === undefined ? {} : { effort }) };
				const args = { ...base, [alias]: value };
				const message = await reject(args, options);
				const context = `${JSON.stringify(args)} → ${message}`;
				const hint = /Unknown parameter "[^"]+"\. ([^{]+)(\{[^{}]+\})/u.exec(message);
				assert.ok(hint, context);
				const [, action, json] = hint;
				const example = JSON.parse(json) as Record<string, unknown>;
				await assertValidRetry(example, context, options);
				if (action.startsWith("Use ")) {
					assert.ok(action.startsWith(`Use "${field}"`), context);
					await assertValidRetry({ ...base, [field]: example[field] }, context, options);
				} else if (action === "Remove it. Example: ") {
					await assertValidRetry(base, context, options);
				} else {
					assert.equal(action, "Remove it and fix the other arguments. Example: ", context);
				}
			}
		}
	}
	assertOffline();
}));

test("ref retries work with saved evidence without pre-aborting", () => withConfigFile({}, async () => {
	const sessionId = "validation-ref-retries";
	const owner = { sessionManager: { getSessionId: () => sessionId } } as ExtensionContext;
	const saved = evidenceStore.put(sessionId, {
		text: "", providerKind: "exa", searchResults: [{ url, citedText: "Some text to find." }],
	});
	assert.ok(saved);
	const { options, assertOffline } = offlineOptions();
	try {
		for (const [base, alias] of [
			[{ ref: `${saved.resultId}:1`, find: "text" }, { Cursor: "token" }],
			[{ ref: saved.resultId }, { Find: "text" }],
		] as const) {
			assert.match(await reject({ ...base, ...alias }, options), /Unknown parameter "(?:Cursor|Find)"\. Remove it\./u);
			const retry = await search("retry", base, undefined, undefined, owner, options);
			assert.equal(retry.isError, false, retry.details.error?.message);
		}
	} finally {
		evidenceStore.clear(sessionId);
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
		'Unknown parameters "url", "limit". Remove them',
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

test("known errors come first and unknown names share one example", async () => {
	const names = Array.from({ length: 50 }, (_, index) => `unknown_${index}`);
	const message = await reject({ ...Object.fromEntries(names.map((name) => [name, true])), query: [] });
	const [known, unknown, ...rest] = message.split("\n");
	assert.match(known, /query accepts 1 to 3 strings/u);
	assert.equal(unknown, `Unknown parameters ${names.map((name) => JSON.stringify(name)).join(", ")}. Remove them and fix the other arguments. Example: {"query":"weather forecast"}`);
	assert.deepEqual(rest, []);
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
