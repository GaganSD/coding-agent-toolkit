import assert from "node:assert/strict";
import test from "node:test";
import { Check } from "typebox/value";

import {
	CLIP_MARKER,
	RESULTS_HEADING,
	SOURCES_HEADING,
	SearchOutputSchema,
	WARNINGS_HEADING,
	formatResult,
	formatWebSearchResult,
	type WebSearchDetails,
} from "../src/format.ts";
import type { StreamResult } from "../src/providers/types.ts";

function textOf(result: { content: { type: string; text?: string }[] }): string {
	const part = result.content[0];
	return part?.type === "text" ? (part.text ?? "") : "";
}

test("sources section is a numbered markdown link list", () => {
	const result: StreamResult = {
		text: "",
		providerKind: "exa",
		sources: [
			{ title: "Exa", url: "https://exa.ai" },
			{ title: "Parallel", url: "https://parallel.ai" },
		],
	};

	assert.equal(
		textOf(formatWebSearchResult(result)),
		`${SOURCES_HEADING} — Exa\n\n1. [Exa](https://exa.ai)\n2. [Parallel](https://parallel.ai)`,
	);
});

test("results section lists each result with a blockquoted excerpt", () => {
	const result: StreamResult = {
		text: "",
		providerKind: "parallel",
		searchResults: [
			{
				title: "First",
				url: "https://example.com/1",
				citedText: "an\nexcerpt  with   spaces",
			},
			{ title: "Second", url: "https://example.com/2", citedText: " \n\t " },
		],
	};

	assert.equal(
		textOf(formatWebSearchResult(result)),
		[
			`${RESULTS_HEADING} — Parallel`,
			"",
			"1. [First](https://example.com/1)",
			"> an excerpt with spaces",
			"",
			"2. [Second](https://example.com/2)",
		].join("\n"),
	);
});

test("excerpts are capped at 400 characters with whitespace collapsed", () => {
	const citedText = `${"word\t ".repeat(200)}tail`;
	const result: StreamResult = {
		text: "",
		providerKind: "exa",
		searchResults: [{ title: "Long", url: "https://example.com", citedText }],
	};

	const lines = textOf(formatWebSearchResult(result)).split("\n");
	const quote = lines.find((line) => line.startsWith("> "));
	assert.ok(quote !== undefined);
	const excerpt = quote.slice(2);

	assert.equal(excerpt, "word ".repeat(80) + CLIP_MARKER);
});

test("a result with no title or url still gets a numbered entry", () => {
	const result: StreamResult = {
		text: "",
		providerKind: "exa",
		searchResults: [{}],
	};

	assert.equal(textOf(formatWebSearchResult(result)), `${RESULTS_HEADING} — Exa\n\n1. Result 1`);
});

test("empty text with zero results emits no orphan header", () => {
	const result: StreamResult = { text: "", providerKind: "exa" };

	const output = formatWebSearchResult(result);
	assert.equal(textOf(output), "0 results — Exa");
	assert.equal(output.details.grounded, false);
	assert.equal(output.details.resultCount, 0);
});

test("warnings section appears only when warnings are present", () => {
	const withWarnings: StreamResult = {
		text: "",
		providerKind: "parallel",
		warnings: ["budget capped", "two queries merged"],
	};
	assert.equal(
		textOf(formatWebSearchResult(withWarnings)),
		`0 results — Parallel\n\n${WARNINGS_HEADING}\n\n- budget capped\n- two queries merged`,
	);

	const withoutWarnings: StreamResult = {
		text: "",
		providerKind: "parallel",
		warnings: [],
	};
	assert.equal(textOf(formatWebSearchResult(withoutWarnings)), "0 results — Parallel");
});

test("sections are ordered text, results, sources, warnings", () => {
	const result: StreamResult = {
		text: "summary line",
		providerKind: "parallel",
		requestId: "search_1",
		searchResults: [{ title: "A", url: "https://a.example", citedText: "hit" }],
		// A source already cited by a result is not repeated in Sources, so this
		// fixture keeps one extra source to still exercise the Sources section.
		sources: [
			{ title: "A", url: "https://a.example" },
			{ title: "Ref", url: "https://ref.example" },
		],
		warnings: ["trimmed"],
	};

	const text = textOf(formatWebSearchResult(result));
	const order = [text.indexOf("summary line"), text.indexOf(RESULTS_HEADING), text.indexOf(SOURCES_HEADING), text.indexOf(WARNINGS_HEADING)];

	assert.deepEqual(order, [...order].sort((a, b) => a - b));
	assert.equal(order.every((index) => index >= 0), true);
	assert.match(text.slice(order[2], order[3]), /https:\/\/ref\.example/u);
	assert.equal(text.split("https://a.example").length, 2, "each citation URL appears only once");
});

test("grounded is false without sources and resultCount is zero without any results", () => {
	const { details } = formatWebSearchResult({ text: "", providerKind: "exa" });

	assert.equal(details.grounded, false);
	assert.equal(details.resultCount, 0);
});

test("source-only and empty batch groups remain structured without repeating the direct text", () => {
	const sources = [{ title: "Citation", url: "https://example.com/source" }];
	const result = formatWebSearchResult({
		text: "", providerKind: "exa",
		queryGroups: [{ query: "source", sources, providers: ["exa"] }, { query: "empty", providers: ["exa"] }],
	});
	assert.equal(Check(SearchOutputSchema, result.structuredContent), true);
	assert.match(textOf(result), /Query 1 — source\n\n1 result · Exa/);
	assert.equal("text" in (result.structuredContent as object), false);
	assert.deepEqual((result.structuredContent as WebSearchDetails).queryGroups, [
		{ query: "source", providers: ["exa"], resultCount: 1, previewCount: 1, sources },
		{ query: "empty", providers: ["exa"], resultCount: 0, previewCount: 0 },
	]);
});

test("formatResult marks truncated output", () => {
	const long = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");

	const truncated = formatResult(long, {}, { maxLines: 3 });
	const expected = "line 0\nline 1\nline 2\n\n[Truncated]";
	assert.equal(textOf(truncated), expected);
	assert.equal((truncated.structuredContent as { text: string }).text, expected);
	assert.equal(textOf(formatResult("short", {})), "short");
});
