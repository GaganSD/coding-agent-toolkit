import assert from "node:assert/strict";
import test from "node:test";

import { applyConfig } from "../src/providers/config.ts";
import { runParallelSearch } from "../src/providers/index.ts";
import { mergeStreamResults } from "../src/providers/results.ts";
import {
	type ProviderKind,
	type StreamResult,
	providerError,
} from "../src/providers/types.ts";

const settings = applyConfig("/tmp/web-search.json", {
	web: { provider: "exa", fallback: ["parallel"] },
});

function hit(kind: ProviderKind, marker: string): StreamResult {
	return {
		text: "",
		providerKind: kind,
		searchResults: [
			{ title: marker, url: `https://${kind}.example/${marker}`, citedText: marker, source: kind },
		],
		sources: [{ title: marker, url: `https://${kind}.example/${marker}` }],
	};
}

const allUp = { exa: true, parallel: true, grep: true, github: true };

test("available providers are merged and failures become warnings", async () => {
	let unavailableCalls = 0;
	const result = await runParallelSearch(
		{ query: "q", settings },
		{
			availability: allUp,
			transports: {
				exa: async () => hit("exa", "exa-hit"),
				parallel: async () => {
					throw providerError("http_error", "Parallel is down.", { status: 503 });
				},
				grep: async () => hit("grep", "grep-hit"),
				sourcegraph: async () => { unavailableCalls++; return hit("sourcegraph", "unavailable"); },
				github: async () => ({
					text: "",
					providerKind: "github",
					searchResults: [],
					sources: [],
				}),
			},
		},
	);

	assert.equal(unavailableCalls, 0);
	assert.deepEqual(result.providers, ["exa", "grep", "github"]);
	assert.deepEqual(result.searchResults?.map((hit) => hit.url), [
		"https://exa.example/exa-hit", "https://grep.example/grep-hit",
	]);
	assert.match(result.warnings?.join("\n") ?? "", /parallel failed \(http_error\)/);
	assert.match(result.warnings?.join("\n") ?? "", /github returned no results/);
});

test("thorough retrieval bounds fan-out to two transports per family", async () => {
	const called: ProviderKind[] = [];
	const kinds: ProviderKind[] = ["exa", "parallel", "brave", "grep", "sourcegraph", "github"];
	const result = await runParallelSearch({ query: "q", settings }, {
		availability: Object.fromEntries(kinds.map((kind) => [kind, true])),
		transports: Object.fromEntries(kinds.map((kind) => [kind, async () => {
			called.push(kind);
			return hit(kind, `${kind}-hit`);
		}])),
	});
	assert.deepEqual(called, ["exa", "parallel", "grep", "sourcegraph"]);
	assert.deepEqual(result.providers, called);
});

test("web fan-out skips code providers and fills its budget despite a missing transport", async () => {
	const contacted = new Set<ProviderKind>();
	const result = await runParallelSearch({ query: "q", settings }, {
		family: "web",
		availability: { exa: true, parallel: true, brave: true, grep: true },
		transports: Object.fromEntries((["parallel", "brave", "grep"] as const).map((kind) => [kind, async () => {
			contacted.add(kind);
			return hit(kind, `${kind}-hit`);
		}])),
	});
	assert.deepEqual(contacted, new Set(["parallel", "brave"]));
	assert.deepEqual(result.searchResults?.map(({ source }) => source), ["parallel", "brave"]);
	assert.match(result.warnings?.join(" ") ?? "", /No transport is registered for exa/);
});

test("if every provider fails the last error surfaces", async () => {
	await assert.rejects(
		runParallelSearch(
			{ query: "q", settings },
			{
				availability: { exa: true, parallel: true },
				transports: {
					exa: async () => {
						throw providerError("timeout", "exa timed out");
					},
					parallel: async () => {
						throw providerError("rate_limited", "parallel 429", { status: 429 });
					},
				},
			},
		),
		(error: unknown) => {
			assert.equal((error as { code: string }).code, "rate_limited");
			return true;
		},
	);
});

test("user abort fails the fan-out even if a provider already resolved", async () => {
	const controller = new AbortController();
	await assert.rejects(
		runParallelSearch(
			{ query: "q", settings, signal: controller.signal },
			{
				availability: { exa: true, grep: true },
				transports: {
					exa: async () => {
						controller.abort();
						return hit("exa", "late");
					},
					grep: async () => hit("grep", "also"),
				},
			},
		),
		(error: unknown) => {
			assert.equal((error as { code: string }).code, "aborted");
			return true;
		},
	);
});

test("an already-aborted signal never starts a provider", async () => {
	const controller = new AbortController();
	controller.abort();
	let called = 0;
	await assert.rejects(
		runParallelSearch(
			{ query: "q", settings, signal: controller.signal },
			{
				availability: { exa: true },
				transports: {
					exa: async () => {
						called++;
						return hit("exa", "nope");
					},
				},
			},
		),
		(error: unknown) => {
			assert.equal((error as { code: string }).code, "aborted");
			return true;
		},
	);
	assert.equal(called, 0);
});

test("no available provider is missing_credentials, not an empty merge", async () => {
	await assert.rejects(
		runParallelSearch(
			{ query: "q", settings },
			{ availability: { exa: false, parallel: false, grep: false, github: false } },
		),
		(error: unknown) => {
			assert.equal((error as { code: string }).code, "missing_credentials");
			return true;
		},
	);
});

test("the merger preserves distinct provider prose and deduplicates repeated prose and citations", () => {
	const merged = mergeStreamResults([
		{
			kind: "exa",
			result: {
				text: "exa prose",
				providerKind: "exa",
				sources: [{ title: "A", url: "https://a.test" }],
			},
		},
		{
			kind: "grep",
			result: { text: "exa prose", providerKind: "grep", searchResults: [{ title: "B", url: "https://b.test" }] },
		},
		{
			kind: "parallel",
			result: {
				text: "parallel prose",
				providerKind: "parallel",
				// Distinct evidence (a second hit) with a shared citation URL.
				searchResults: [
					{ title: "A again", url: "https://a.test", source: "parallel" },
				],
				sources: [{ title: "A again", url: "https://a.test" }],
			},
		},
	]);
	assert.equal(merged.text, "exa prose\n\nparallel prose");
	assert.deepEqual(merged.searchResults?.map(({ url }) => url), ["https://b.test", "https://a.test"]);
	assert.deepEqual(merged.sources, [{ title: "A", url: "https://a.test" }, { title: "B", url: "https://b.test" }]);
});
