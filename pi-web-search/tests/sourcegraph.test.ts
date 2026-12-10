import assert from "node:assert/strict";
import test from "node:test";

import { applyConfig } from "../src/providers/config.ts";
import { type FetchLike } from "../src/providers/http.ts";
import { sourcegraphSearch } from "../src/providers/sourcegraph.ts";

const settings = applyConfig("/unused.json", { maxResults: 5 });

test("Sourcegraph sends an exact repository filter alongside the literal, language and result limit", async () => {
	for (const [repo, nearMiss] of [
		["facebook/react", "facebook/react-native"],
		["vercel/next.js", "vercel/nextXjs"],
		["github.com/vercel/next.js", "vercel/nextXjs"],
	]) {
		const queries: Array<string | null> = [];
		await sourcegraphSearch({ query: `useState( repo:${repo} language:"Protocol Buffer"`, settings }, {
			fetchImpl: async (url) => {
				queries.push(new URL(url).searchParams.get("q"));
				return new Response("event: done\ndata: {}\n\n");
			},
		});
		const [sent] = queries;
		assert.ok(sent);
		assert.match(sent, /^useState\( /);
		assert.match(sent, /\blang:"Protocol Buffer"/);
		assert.match(sent, /\bcount:5\b/);
		const quoted = sent.match(/repo:("(?:\\.|[^"\\])*")/)?.[1];
		assert.ok(quoted);
		const pattern = new RegExp(JSON.parse(quoted));
		const slug = repo.replace(/^github\.com\//, "");
		assert.ok(pattern.test(`github.com/${slug}`));
		assert.ok(!pattern.test(`github.com/${nearMiss}`));
		assert.ok(!pattern.test(`othergithub.com/${slug}`));
	}
});

test("Sourcegraph stream matches become public file hits", async () => {
	const body = [
		"event: matches",
		`data: ${JSON.stringify([{
			type: "content",
			repository: "github.com/vercel/next.js",
			path: "packages/next/index.ts",
			commit: "abc",
			lineMatches: [{ line: "export function useState(", lineNumber: 10 }],
		}])}`,
		"",
		"event: done",
		"data: {}",
		"",
	].join("\n");
	const result = await sourcegraphSearch({ query: "useState(", settings }, { fetchImpl: async () => new Response(body) });
	const hits = result.searchResults!;
	assert.equal(hits.length, 1);
	assert.equal(hits[0].title, "vercel/next.js/packages/next/index.ts");
	assert.equal(
		hits[0].url,
		"https://github.com/vercel/next.js/blob/abc/packages/next/index.ts",
	);
	assert.match(hits[0].citedText ?? "", /useState/);
});

test("malformed Sourcegraph matches are a parse error, not an empty success", async () => {
	await assert.rejects(sourcegraphSearch({ query: "useState(", settings }, {
		fetchImpl: async () => new Response("event: matches\ndata: not-json\n\n"),
	}), { code: "parse_error", message: /JSON array/ });
});

test("a Sourcegraph error after matches keeps the hits and warns", async () => {
	const fetchImpl: FetchLike = async () => new Response([
		"event: matches",
		`data: ${JSON.stringify([{ repository: "github.com/acme/thing", path: "a.ts", lineMatches: [{ line: "ok" }] }])}`,
		"",
		"event: error",
		`data: ${JSON.stringify({ message: "shard failed" })}`,
		"",
	].join("\n"), { headers: { "content-type": "text/event-stream" } });
	const result = await sourcegraphSearch({
		query: "ok",
		settings: applyConfig("/tmp/c.json", { maxResults: 3 }),
	}, { fetchImpl });
	assert.equal(result.searchResults?.length, 1);
	assert.deepEqual(result.coverage, { incomplete: true });
	assert.match(result.warnings?.join(" ") ?? "", /incomplete.*shard failed/);
});

test("Sourcegraph alerts are warnings; fatal errors stay retryable", async () => {
	const alert = await sourcegraphSearch({ query: "useState(", settings }, {
		fetchImpl: async () => new Response('event: alert\ndata: {"title":"No repositories found","description":"try another repo"}\n\n'),
	});
	assert.equal(alert.searchResults?.length, 0);
	assert.match(alert.warnings?.join(" ") ?? "", /No repositories found/);

	const fetchImpl: FetchLike = async () => new Response(
		["event: error", `data: ${JSON.stringify({ message: "shard failed" })}`, ""].join("\n"),
		{ headers: { "content-type": "text/event-stream" } },
	);
	await assert.rejects(sourcegraphSearch({
		query: "useState(",
		settings: applyConfig("/tmp/c.json", { maxResults: 3 }),
	}, { fetchImpl }), (error: { code?: string; retryable?: boolean }) => {
		assert.equal(error.code, "tool_error");
		assert.equal(error.retryable, true);
		return true;
	});
});
