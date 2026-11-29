import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { context7Libraries, readContext7Labels, scoreContext7 } from "../harness/context7.ts";
import { readablePage } from "../harness/read.ts";
import { failureCause } from "../harness/tasks.ts";
import { assessOffTopic } from "../../../pi-web-search/src/classifier/offtopic.ts";
import { fixtureResult } from "../offtopic.ts";

const label = { phrasing: "next middleware", context7_id: "/vercel/next.js", alias_ids: ["/vercel/nextjs"] };
const unlabeled = { phrasing: "no library", context7_id: null, alias_ids: [] };

test("Context7 reports distinct libraries in rank order and scores the first and top three", () => {
	const result = { details: {
		searchResults: [{ url: "https://nextjs.org/docs" }],
		warnings: ["Context7 used /vercel/next.js. Other matches: /vercel/next.js, /vercel/nextjs, /websites/nextjs. Re-query with library:<id> to switch."],
	} };
	const libraries = context7Libraries(result);
	assert.deepEqual(libraries, ["/vercel/next.js", "/vercel/nextjs", "/websites/nextjs"]);
	assert.deepEqual(scoreContext7(libraries, label), { rank1: true, top3: true });
	assert.deepEqual(scoreContext7(["/other/a", "/other/b", "/vercel/nextjs"], label), { rank1: false, top3: true });
	assert.deepEqual(scoreContext7(["/other/a", "/other/b", "/other/c", "/vercel/next.js"], label), { rank1: false, top3: false });
	assert.deepEqual(scoreContext7(libraries, unlabeled), { rank1: false, top3: false });
	// A single match names its library even when the first hit is the library's own docs site.
	assert.deepEqual(context7Libraries({ details: { searchResults: [{ url: "https://svelte.dev/docs" }],
		warnings: ["Context7 used /sveltejs/svelte."] } }), ["/sveltejs/svelte"]);
});

test("Context7 labels accept unlabeled rows and reject duplicate phrasing and invalid aliases", (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-context7-labels-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "context7-labels.json");
	writeFileSync(path, JSON.stringify([label, unlabeled]));
	assert.deepEqual(readContext7Labels(path, "final"), [label, unlabeled]);
	writeFileSync(path, JSON.stringify([label, label]));
	assert.throws(() => readContext7Labels(path, "final"), /Duplicate Context7 phrasing/u);
	writeFileSync(path, JSON.stringify([{ phrasing: "x", context7_id: "/a/b", alias_ids: [""] }]));
	assert.throws(() => readContext7Labels(path, "final"), /Invalid Context7 aliases/u);
});

test("URL reads need 500 characters and reject challenge pages", () => {
	assert.equal(readablePage("x".repeat(500)), true);
	assert.equal(readablePage("x".repeat(499)), false);
	assert.equal(readablePage("Just a moment... " + "x".repeat(600)), false);
	assert.equal(readablePage("Access denied " + "x".repeat(600)), false);
});

test("task reports classify failures by their recorded diagnostics", () => {
	for (const text of [
		"search failed (invalid_input): Use exactly one of query, urls, or ref.",
		"search failed (unknown): urls do not accept effort.",
		"search failed (scope_conflict): scope both requires effort thorough.",
		"search failed (parse_error): find reads one stored excerpt: use a hit ref (resultId:index) from the listing.",
		"search failed (parse_error): \"Copying\" not found in stored excerpt. Stored text is provider-returned evidence, not a full page.",
		"Validation failed for tool \"search\": query: must be string",
		"Tool call \"search\" was not executed: the response hit the output token limit.",
	]) assert.equal(failureCause({ text }), "validation", text);
	for (const text of [
		"search failed (aborted): Recorded transport aborted (body)\nsourcegraph.com Recorded transport aborted (body)",
		"search failed (parse_error): Evidence is unavailable: expired, evicted, reloaded, or from another session.",
	]) assert.equal(failureCause({ text }), "recording", text);
	for (const text of [
		"search failed (http_error): HTTP 403: blocked",
		"search failed (parse_error): Jina Reader returned a different page; content withheld.",
	]) assert.equal(failureCause({ text }), "provider", text);
	assert.equal(failureCause(undefined), undefined);
});

test("off-topic fixtures reach the classifier as search results", async () => {
	const result = fixtureResult([{ title: "Next.js middleware", url: "https://docs.example/middleware", excerpt: "Middleware runs before a request completes." }]);
	// A zero-character limit stops before any model call, but only once candidates exist.
	const assessment = await assessOffTopic("next middleware", result, 0, {} as never);
	assert.match(assessment.warning ?? "", /classifier limit/u);
});
