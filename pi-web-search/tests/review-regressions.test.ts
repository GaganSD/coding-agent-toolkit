import assert from "node:assert/strict";
import test from "node:test";

import { parseGrepSearchText } from "../src/providers/grep.ts";
import type { SearchResultDetail } from "../src/providers/types.ts";
import { providerError } from "../src/providers/types.ts";
import { augmentResults } from "../src/classifier/augment.ts";
import { DEFAULT_CLASSIFIER_SETTINGS, type ClassifierSettings } from "../src/providers/config.ts";
import { classifierRegistry } from "./fixtures/native-classifier.ts";

function settingsWith(over: Partial<ClassifierSettings> = {}): ClassifierSettings {
	return { ...DEFAULT_CLASSIFIER_SETTINGS, enabled: true, provider: "typesafe", model: "jev-latest", ...over };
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

test("blank lines and apparent headers inside a grep snippet survive as code", () => {
	const text = [
		"Repository: acme/thing",
		"Path: src/db.ts",
		"URL: https://github.com/acme/thing/blob/main/src/db.ts",
		"",
		"Snippets:",
		"--- Snippet 1 (Line 4) ---",
		"const config = {",
		'  Repository: "https://example.com",',
		"",
		'  Path: "/etc/passwd",',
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
	assert.equal(results[0].citedText, 'const config = {\n  Repository: "https://example.com",\n\n  Path: "/etc/passwd",\n};');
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
