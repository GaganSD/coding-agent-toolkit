import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Check } from "typebox/value";

import type {
	AgentToolResult,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { SearchOutputSchema, type WebSearchDetails } from "../src/format.ts";
import { CONFIG_PATH_ENV_VAR } from "../src/providers/config.ts";
import type { SearchTransport } from "../src/providers/index.ts";
import { type StreamResult, providerError } from "../src/providers/types.ts";
import { MCP_PROTOCOL_VERSION } from "../src/providers/mcp.ts";
import type { FetchLike } from "../src/providers/http.ts";
import { exaObjective } from "../src/providers/exa.ts";
import { SearchSchema, search } from "../src/search.ts";
import { renderResult } from "../src/ui/transcript.ts";
import { plainTheme } from "./fixtures/panel.ts";

const VALID_CONFIG = JSON.stringify({ web: { provider: "exa", fallback: [] } });

const SEARCH_RESULT: StreamResult = {
	text: "",
	providerKind: "exa",
	requestId: "req_1",
	searchResults: [{ title: "Exa", url: "https://exa.ai", citedText: "search infra" }],
	sources: [{ title: "Exa", url: "https://exa.ai" }],
};

/** Context is unused by search; the tool only needs the provider settings. */
const ctx = {} as unknown as ExtensionContext;

async function withConfigFile(
	contents: string,
	run: (configPath: string) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi-web-search-"));
	const configPath = join(dir, "web-search.json");
	const previous = process.env[CONFIG_PATH_ENV_VAR];
	try {
		await writeFile(configPath, contents, "utf-8");
		process.env[CONFIG_PATH_ENV_VAR] = configPath;
		await run(configPath);
	} finally {
		if (previous === undefined) {
			delete process.env[CONFIG_PATH_ENV_VAR];
		} else {
			process.env[CONFIG_PATH_ENV_VAR] = previous;
		}
		await rm(dir, { recursive: true, force: true });
	}
}

function textOf(result: AgentToolResult<WebSearchDetails>): string {
	const part = result.content[0];
	return part?.type === "text" ? part.text : "";
}

async function assertToolError(
	promise: Promise<AgentToolResult<WebSearchDetails>>,
	check: (error: NonNullable<WebSearchDetails["error"]>) => boolean,
) {
	const result = await promise;
	assert.equal(result.isError, true);
	assert.ok(result.details.error);
	assert.equal(check(result.details.error), true);
	assert.equal(Check(SearchOutputSchema, result.structuredContent), true);
	const data = result.structuredContent as { status: string; error?: WebSearchDetails["error"] };
	assert.equal(data.status, "error");
	assert.deepEqual(data.error, JSON.parse(JSON.stringify(result.details.error)));
}

function recordingTransport(
	result: StreamResult,
	calls: { query: string; urls?: string[]; maxResults: number }[],
): SearchTransport {
	return async (req) => {
		calls.push({
			query: req.query,
			urls: req.urls,
			maxResults: req.settings.maxResults,
		});
		return result;
	};
}

test("the host schema accepts all three search modes and enforces retrieval limits", () => {
	const query = "x".repeat(4_000);
	for (const args of [
		{ query },
		{ query: ["first", "second", query], domains: ["example.test"], recency: "week" },
		{ query: "API", scope: "both", effort: "thorough" },
		{ urls: Array(20).fill("https://example.test") },
		{ ref: "opaque:1", cursor: "opaque-page" },
	]) assert.equal(Check(SearchSchema, args), true);
	for (const args of [
		{ query: `${query}x` },
		{ query: ["short", `${query}x`] },
		{ query: ["first", "second", "third", "fourth"] },
		{ urls: Array(21).fill("https://example.test") },
	]) assert.equal(Check(SearchSchema, args), false);
	assert.ok(exaObjective(query).length <= 4_096, "The longest allowed query fits Exa's objective limit");
});

test("an invalid config file returns structured failure with invalid_config without touching the network", async () => {
	let transportCalls = 0;
	await withConfigFile("{ not json", async (configPath) => {
		await assertToolError(
			search(
				"call_1",
				{ query: "hi" },
				undefined,
				undefined,
				ctx,
				{ transports: { exa: async () => { transportCalls++; return SEARCH_RESULT; } } },
			),
			(error: { code?: string; configPath?: string; message?: string }) => {
				assert.equal(error.code, "invalid_config");
				assert.equal(error.configPath, configPath);
				assert.match(String(error.message), /^search failed \(invalid_config\): /);
				return true;
			},
		);
	});
	assert.equal(transportCalls, 0);
});

test("a search failure returns structured failure naming the originating tool", async () => {
	await withConfigFile(VALID_CONFIG, async () => {
		await assertToolError(
			search(
				"call_1",
				{ query: "hi" },
				undefined,
				undefined,
				ctx,
				{
					transports: {
						exa: async () => {
							throw providerError("http_error", "Exa is down.", { status: 503 });
						},
					},
				},
			),
			(error: { code?: string; status?: number; message?: string }) => {
				assert.equal(error.code, "http_error");
				assert.equal(error.status, 503);
				assert.equal(error.message, "search failed (http_error): Exa is down.");
				return true;
			},
		);
	});
});

test("scope both errors explain how to enable Multi-source or split the calls", async () => {
	await withConfigFile(VALID_CONFIG, async (configPath) => {
		const disabled = await search("call_1", { query: "both", scope: "both" }, undefined, undefined, ctx);
		assert.equal(disabled.details.error?.code, "invalid_config");
		assert.equal(disabled.details.error?.message,
			`search failed (invalid_config): scope "both" runs a multi-source search, which is off. Turn on Multi-source in /web-search (or set "research": {"enabled": true} in ${configPath}), or make separate scope "web" and scope "code" calls.`);
		const fast = await search("call_1", { query: "both", scope: "both", effort: "fast" }, undefined, undefined, ctx);
		assert.equal(fast.details.error?.code, "scope_conflict");
		assert.equal(fast.details.error?.message,
			'search failed (scope_conflict): scope "both" always uses thorough effort. Remove effort, or make separate scope "web" and scope "code" calls.');
	});
});

test("thorough search fans out in the requested scope", async () => {
	await withConfigFile(
		JSON.stringify({ research: { enabled: true }, web: { provider: "exa", fallback: [] } }),
		async () => {
			const result = await search(
				"call_1",
				{ query: "AbortSignal.any", scope: "both" },
				undefined,
				undefined,
				ctx,
				{
					availability: { exa: true, grep: true },
					transports: {
						exa: recordingTransport(SEARCH_RESULT, []),
						grep: async () => ({
							text: "",
							providerKind: "grep",
							searchResults: [
								{ title: "code", url: "https://grep.example", citedText: "fn", source: "grep" },
							],
							sources: [{ title: "code", url: "https://grep.example" }],
						}),
					},
				},
			);
			assert.equal(result.details.scope, "both");
			assert.deepEqual(result.details.providers, ["exa", "grep"]);
			assert.equal(result.details.resultCount, 2);
			assert.doesNotMatch(textOf(result), /parallel skipped|github skipped/);
			assert.match(result.details.warnings?.join(" ") ?? "", /parallel skipped|github skipped/);
		},
	);
});

/** Drives the real grep provider: the no-match warning lives there, not in the transport stub. */
async function runGrepProvider(query: string, reply: string) {
	const { grepSearch } = await import("../src/providers/grep.ts");
	const frame = (m: unknown) => `event: message\ndata: ${JSON.stringify(m)}\n\n`;
	const fetchImpl: FetchLike = (_url, init) => {
		const method = (JSON.parse(init.body ?? "{}") as { method?: string }).method;
		if (method === "initialize") {
			return Promise.resolve(new Response(frame({
				jsonrpc: "2.0", id: 1, result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {} },
			})) as Response);
		}
		if (method === "notifications/initialized") {
			return Promise.resolve(new Response("") as Response);
		}
		return Promise.resolve(new Response(frame({
			jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: reply }] },
		})) as Response);
	};
	return grepSearch(
		{
			query,
			settings: { timeoutMs: 5000, maxResults: 5, researchEnabled: false },
			signal: undefined,
		} as unknown as Parameters<typeof grepSearch>[0],
		{ fetchImpl },
	);
}

test("zero code hits are a warning, not a rendered result", async () => {
	const result = await runGrepProvider(
		"sync_fs_poll repo:torvalds/linux",
		"No results found for your query.",
	);
	assert.deepEqual(result.searchResults, [], "an empty search reports no hits");
	assert.equal(result.sources?.length, 0);
	assert.match(
		result.warnings?.join(" ") ?? "",
		/repo:torvalds\/linux\. That repository may not be indexed/,
	);
	assert.doesNotMatch(result.warnings?.join(" ") ?? "", /No results found for your query/);
});

test("zero code hits without a repo qualifier suggest a shorter pattern", async () => {
	const result = await runGrepProvider(
		"import parseArgs from node:util",
		"No results found for your query.",
	);
	assert.match(result.warnings?.join(" ") ?? "", /shorter literal identifier/);
});

test("fallback results replace empty grep.app advice and hide its language warning", () => withConfigFile('{"code":{"provider":"grep","fallback":["sourcegraph"]}}', async () => {
	const result = await search("grep", { query: "parseArgs language:TypeScript", scope: "code" }, undefined, undefined, ctx, {
		availability: { grep: true, sourcegraph: true },
		transports: {
			grep: (req) => runGrepProvider(req.query, "No results found for your query."),
			sourcegraph: async () => ({
				text: "", providerKind: "sourcegraph",
				searchResults: [{ title: "src/index.ts", url: "https://github.com/acme/thing/blob/HEAD/src/index.ts", source: "sourcegraph" }],
				sources: [{ title: "src/index.ts", url: "https://github.com/acme/thing/blob/HEAD/src/index.ts" }],
			}),
		},
	});
	assert.equal(result.isError, false);
	const warnings = result.details.warnings?.join(" ") ?? "";
	assert.match(warnings, /grep\.app had no matches; results are from Sourcegraph\./u);
	assert.doesNotMatch(warnings, /shorter literal identifier|retry without|language filter is unreliable|grep returned no results/iu);
}));

test("an unparseable grep.app reply does not render as a no-match in either view", () => withConfigFile('{"code":{"provider":"grep","fallback":[]}}', async () => {
	const args = { query: "parseArgs", scope: "code" } as const;
	const result = await search("grep", args, undefined, undefined, ctx, {
		availability: { grep: true }, transports: { grep: (req) => runGrepProvider(req.query, "500: Internal Server Error") },
	});
	assert.match(result.details.warnings?.join(" ") ?? "", /could not parse: 500: Internal Server Error/);
	assert.deepEqual(result.details.unreadableProviders, ["grep"]);
	assert.doesNotMatch(JSON.stringify(result.structuredContent), /unreadableProviders/);
	for (const expanded of [false, true]) {
		const text = renderResult(result, { expanded, isPartial: false }, plainTheme, { args, isError: false, state: {} }).render(78).join(" ");
		assert.match(text, /Couldn’t interpret grep\.app’s response/u);
		assert.doesNotMatch(text, /No matches|500: Internal Server Error/u);
	}
}));
