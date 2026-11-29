import assert from "node:assert/strict";
import test from "node:test";

import { applyConfig } from "../src/providers/config.ts";
import { parseGrepSearchText } from "../src/providers/grep.ts";
import type { SearchResultDetail } from "../src/providers/types.ts";
import { providerError } from "../src/providers/types.ts";
import type { JudgeAnswer, ClassifierResponse } from "../src/classifier/api.ts";
import { augmentResults } from "../src/classifier/augment.ts";
import { applyPolicy, type Candidate } from "../src/classifier/judge.ts";
import { DEFAULT_CLASSIFIER_SETTINGS, type ClassifierSettings } from "../src/providers/config.ts";
import { classifierRegistry } from "./fixtures/native-classifier.ts";

const CANDS: Candidate[] = [
	{ index: 0, title: "A", url: "https://a.example", excerpt: "alpha" },
	{ index: 1, title: "B", url: "https://b.example", excerpt: "beta" },
];

function settingsWith(over: Partial<ClassifierSettings> = {}): ClassifierSettings {
	return { ...DEFAULT_CLASSIFIER_SETTINGS, enabled: true, provider: "typesafe", model: "jev-latest", ...over };
}

const noul = (n: number): JudgeAnswer => ({ type: "bool", probability: n });
const choice = (c: string, p: number): JudgeAnswer => ({
	type: "choice",
	choice: c,
	probabilities: { [c]: p },
	confidence: p,
});

function answer(over: Record<string, JudgeAnswer> = {}): ClassifierResponse {
	return {
		answers: {
			c0_answers: noul(0.9),
			c0_offtopic: noul(0.05),
			c0_selfcontained: noul(0.9),
			c0_safety: choice("safe", 0.99),
			c1_answers: noul(0.8),
			c1_offtopic: noul(0.1),
			c1_selfcontained: noul(0.8),
			c1_safety: choice("safe", 0.99),
			sufficient: noul(0.9),
			...over,
		},
	};
}

function stream(results: SearchResultDetail[]) {
	return {
		text: "",
		providerKind: "exa" as const,
		searchResults: results,
		sources: results.map((r) => ({ title: r.title ?? "", url: r.url ?? "" })),
	};
}

// --- grep parser: blank lines are content, not boundaries -------------------

test("a snippet containing blank lines is not truncated", () => {
	// Verified live 2026-09-30: 5 of 23 snippet lines were blank. A parser that
	// treats a blank line as a boundary cuts every real snippet short.
	const text = [
		"Repository: acme/thing",
		"Path: src/server.ts",
		"URL: https://github.com/acme/thing/blob/main/src/server.ts",
		"",
		"Snippets:",
		"--- Snippet 1 (Line 10) ---",
		"export function handler() {",
		"",
		"  const body = parse(req);",
		"",
		"  return respond(body);",
		"}",
	].join("\n");
	const results = parseGrepSearchText(text, 10);
	assert.equal(results.length, 1);
	assert.match(
		results[0].citedText ?? "",
		/export function handler\(\) \{[\s\S]*respond\(body\)[\s\S]*\}/,
		"the whole function body, including its blank lines, must survive",
	);
});

test("a Repository: string inside a snippet does not start a new hit", () => {
	const text = [
		"Repository: acme/thing",
		"Path: src/db.ts",
		"URL: https://github.com/acme/thing/blob/main/src/db.ts",
		"",
		"Snippets:",
		"--- Snippet 1 (Line 4) ---",
		"const config = {",
		'  Repository: "https://example.com",',
		"};",
		"",
		"Repository: other/lib",
		"Path: index.js",
		"URL: https://github.com/other/lib/blob/main/index.js",
		"",
		"Snippets:",
		"--- Snippet 1 (Line 1) ---",
		"module.exports = {};",
	].join("\n");
	const results = parseGrepSearchText(text, 10);
	assert.equal(results.length, 2);
	assert.equal(results[0].title, "acme/thing/src/db.ts");
	assert.equal(results[1].title, "other/lib/index.js");
});

test("a second hit with no blank line before it is still parsed", () => {
	const text = [
		"Repository: a/one",
		"Path: a.ts",
		"URL: https://github.com/a/one/blob/main/a.ts",
		"Snippets:",
		"--- Snippet 1 (Line 1) ---",
		"const a = 1;",
		"Repository: b/two",
		"Path: b.ts",
		"URL: https://github.com/b/two/blob/main/b.ts",
		"Snippets:",
		"--- Snippet 1 (Line 1) ---",
		"const b = 2;",
	].join("\n");
	const results = parseGrepSearchText(text, 10);
	assert.equal(results.length, 2, "a missing blank line must not lose a hit");
	assert.deepEqual(results.map((r) => r.url), [
		"https://github.com/a/one/blob/main/a.ts",
		"https://github.com/b/two/blob/main/b.ts",
	]);
});

// --- classifier policy: fail closed, and never select a suppressed excerpt ----------

test("a missing sufficient verdict fails closed", () => {
	// A truncated payload must not read as "these results are enough", which is
	// the one verdict that silently misleads the model.
	const outcome = applyPolicy(CANDS, answer({ sufficient: undefined as never }), settingsWith());
	assert.equal(outcome.sufficient, false);
});

test("augment never hoists an uncited top-level answer", async () => {
	const out = await augmentResults(
		{ query: "q", settings: { classifier: settingsWith() } as never },
		stream([
			{ title: "A", url: "https://a.example", citedText: "the exact excerpt" },
			{ title: "B", url: "https://b.example", citedText: "other" },
		]),
		{
			modelRegistry: classifierRegistry(answer()),
		},
	);
	assert.equal(out.text, "", "classifier must not hoist an uncited top-level answer");
	assert.equal(out.searchResults?.[0]?.citedText, "the exact excerpt");
});

test("two results sharing a url stay distinct results", async () => {
	const out = await augmentResults(
		{ query: "q", settings: { classifier: settingsWith() } as never },
		stream([
			{ title: "A", url: "https://same.example", citedText: "from search" },
			{ title: "A", url: "https://same.example", citedText: "from contents" },
		]),
		{
			modelRegistry: classifierRegistry(answer({ c1_answers: noul(0.99), c1_offtopic: noul(0), c1_selfcontained: noul(0.99) })),
		},
	);
	// Keying the merge on url collapsed these into one; index must be used.
	assert.equal(out.searchResults?.length, 2);
});

// --- classifier is bounded ---------------------------------------------------------

test("a parent deadline during optional judging returns cited results with a warning", async () => {
	const controller = new AbortController();
	controller.abort(providerError("timeout", "search exceeded 20000ms."));
	let requests = 0;
	const input = stream([{ title: "A", url: "https://a.example", citedText: "alpha" }]);
	const out = await augmentResults(
		{ query: "q", signal: controller.signal, settings: { classifier: settingsWith() } as never },
		input,
		{ modelRegistry: classifierRegistry(async () => { requests++; throw new Error("should not start"); }) },
	);
	assert.equal(requests, 0);
	assert.deepEqual(out.searchResults, input.searchResults);
	assert.equal(out.classifierStatus, "unavailable");
	assert.match(out.warnings?.join(" ") ?? "", /operation timeout/);
});

// --- config -------------------------------------------------

test("a non-positive timeout falls back to the default", () => {
	// 0 disables the deadline entirely, which is never what an operator meant.
	assert.equal(applyConfig("/c.json", { timeoutMs: 0 }).timeoutMs, 20_000);
	assert.equal(applyConfig("/c.json", { timeoutMs: -5 }).timeoutMs, 20_000);
	assert.equal(applyConfig("/c.json", { timeoutMs: 5 }).timeoutMs, 1_000);
});
