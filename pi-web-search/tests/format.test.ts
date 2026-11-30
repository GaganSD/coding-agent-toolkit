import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";

import {
	SearchOutputSchema,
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
		"## Sources — Exa\n\n1. [Exa](https://exa.ai)\n2. [Parallel](https://parallel.ai)",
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
			"## Results — Parallel",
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

	assert.equal(excerpt, "word ".repeat(80) + "…");
});

test("a result with no title or url still gets a numbered entry", () => {
	const result: StreamResult = {
		text: "",
		providerKind: "exa",
		searchResults: [{}],
	};

	assert.equal(textOf(formatWebSearchResult(result)), "## Results — Exa\n\n1. Result 1");
});

test("empty text with zero results emits no orphan header", () => {
	const result: StreamResult = { text: "", providerKind: "exa" };

	const output = formatWebSearchResult(result);
	assert.equal(textOf(output), "0 results — Exa");
	assert.equal(output.details.grounded, false);
	assert.equal(output.details.resultCount, 0);
	assert.equal(output.details.grounded, false);
});

test("results, additional citations and warning bullets follow the provider summary", () => {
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
		warnings: ["budget capped", "two queries merged"],
	};

	const output = formatWebSearchResult(result);
	const text = textOf(output);
	assert.match(text, /^summary line\n\n## Results\b[\s\S]+\n## Sources\n\n1\. \[Ref\]\(https:\/\/ref\.example\)\n\n## Warnings\n\n- budget capped\n- two queries merged$/u);
	assert.equal(text.split("https://a.example").length, 2, "the hit's URL appears only once");
	assert.deepEqual((output.structuredContent as WebSearchDetails).sources, [{ title: "Ref", url: "https://ref.example" }]);
	assert.equal(Check(SearchOutputSchema, output.structuredContent), true);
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

test("oversized plain-text output is clipped at Pi's line limit and marked in both outputs", () => {
	const head = Array.from({ length: DEFAULT_MAX_LINES }, () => "row").join("\n");
	const output = formatResult(`${head}\nomitted row`, {});
	const expected = `${head}\n\n[Truncated]`;
	assert.equal(textOf(output), expected);
	assert.equal(output.details.truncated, true);
	assert.deepEqual(output.structuredContent, { status: "success", text: expected, truncated: true });
});
