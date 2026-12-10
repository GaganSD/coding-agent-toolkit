import assert from "node:assert/strict";
import test from "node:test";

import { applyConfig } from "../src/providers/config.ts";
import { githubToken } from "../src/env.ts";
import { githubSearch } from "../src/providers/github.ts";
import { normalizeHttpError } from "../src/providers/http.ts";
import { runSearch } from "../src/providers/index.ts";
import { providerError } from "../src/providers/types.ts";

const settings = applyConfig("/tmp/c.json", {
	code: { provider: "grep", fallback: ["sourcegraph", "github"] },
});

test("a retryable code failure continues, then keeps the last empty result", async () => {
	const result = await runSearch({ query: "q", settings }, {
		family: "code",
		availability: { grep: true, sourcegraph: true },
		transports: {
			grep: async () => {
				throw providerError("http_error", "HTTP 504", { status: 504, retryable: true });
			},
			sourcegraph: async () => ({ text: "", providerKind: "sourcegraph", searchResults: [], sources: [] }),
		},
	});
	assert.equal(result.providerKind, "sourcegraph");
	assert.match(result.warnings?.join(" ") ?? "", /grep failed \(http_error\)/);
});

test("GitHub quota 403s trigger code fallback while permission 403s stop", async (t) => {
	const previous = process.env.GH_TOKEN;
	process.env.GH_TOKEN = "fixture-token";
	t.after(() => {
		if (previous === undefined) delete process.env.GH_TOKEN;
		else process.env.GH_TOKEN = previous;
	});
	const request = { query: "q", settings: applyConfig("/tmp/c.json", { code: { provider: "github", fallback: ["grep"] } }) };
	const search = (headers: Record<string, string>) => runSearch(request, {
		family: "code",
		availability: { github: true, grep: true },
		transports: {
			github: (req) => githubSearch(req, { fetchImpl: async () => Response.json({ message: "Forbidden" }, { status: 403, headers }) }),
			grep: async () => ({ text: "", providerKind: "grep", searchResults: [], sources: [] }),
		},
	});
	const throttlingHeaders: Record<string, string>[] = [{ "x-ratelimit-remaining": "0" }, { "retry-after": "15" }];
	for (const headers of throttlingHeaders) {
		const result = await search(headers);
		assert.equal(result.providerKind, "grep");
		assert.match(result.warnings?.join(" ") ?? "", /github failed \(rate_limited\)/);
	}
	await assert.rejects(search({ "x-ratelimit-remaining": "10" }), { code: "http_error", status: 403, retryable: false });
	await assert.rejects(githubSearch(request, {
		fetchImpl: async () => Response.json({}, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 3600) } }),
	}), { code: "rate_limited", status: 403, retryable: true, retryAfterMs: 60_000 });
});

test("HTML error pages are not dumped into the tool error", () => {
	const error = normalizeHttpError(
		{ ok: false, status: 504, headers: { get: () => null }, text: async () => "" },
		"<!doctype html><html><title>500: Internal Server Error</title></html>",
	);
	assert.equal(error.code, "http_error");
	assert.equal(error.status, 504);
	assert.match(error.message, /HTML error page/);
	assert.doesNotMatch(error.message, /<!doctype|<title>/i);
});

test("githubToken uses an injected gh reader only after env and auth miss", () => {
	assert.equal(
		githubToken({
			env: {},
			readCredential: () => undefined,
			readGhToken: () => " cli-token ",
		}),
		"cli-token",
	);
	assert.equal(
		githubToken({
			env: {},
			readCredential: () => ({ type: "api_key", key: "stored" }),
			readGhToken: () => assert.fail("should not run gh when a stored key is available"),
		}),
		"stored",
	);
	assert.equal(githubToken({ env: {}, readCredential: () => undefined }), undefined);
});
