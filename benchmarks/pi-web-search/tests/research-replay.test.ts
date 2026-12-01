import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import dns from "node:dns";
import { lookup, resolve4, Resolver } from "node:dns/promises";
import { once } from "node:events";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approvedInput, claimOutput } from "../harness/provenance.ts";
import { Replay, retrieve } from "../harness/replay.ts";

function rpc(id: number, query: string, options: Record<string, unknown> = {}): RequestInit {
	return { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
		params: { name: "web_search_exa", arguments: { query, ...options } },
	}) };
}

test("Exa variants share sanitized evidence and offline replay denies network access", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-research-replay-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "responses.json");
	const original = t.mock.method(globalThis, "fetch", async () => Response.json({
		jsonrpc: "2.0", id: 123, result: { content: [{ type: "text",
			text: "Title: Example\nURL: https://example.org/doc?api_key=placeholder\nHighlights:\nRecorded text",
		}], requestId: "provider-request" },
	}));
	const writer = new Replay(path, true, "draft");
	const restoreLive = writer.install("model");
	try {
		await retrieve(() => fetch("https://mcp.exa.ai/mcp", rpc(7, "test query", { objective: "test objective", numResults: 8 })));
		writer.save();
	} finally { restoreLive(); }
	assert.doesNotMatch(readFileSync(path, "utf8"), /test query|placeholder|provider-request/u);
	const recordingCalls = original.mock.callCount();
	const reader = new Replay(path, false, "draft");
	const restoreOffline = reader.install();
	try {
		const response = await fetch("https://mcp.exa.ai/mcp?tools=web_search_exa", rpc(99, "test query", { numResults: 5 }));
		const value = await response.json();
		assert.equal(value.id, 99);
		assert.match(value.result.content[0].text, /Recorded text/u);
		const expectMiss = async (request: () => Promise<unknown>) => {
			reader.misses.length = 0;
			await assert.rejects(async () => request(), /Replay miss/u);
			assert.ok(reader.misses.length > 0, "a caught miss must still mark the replay incomplete");
		};
		await expectMiss(() => fetch("https://mcp.exa.ai/mcp", rpc(100, "different test query")));
		await expectMiss(async () => {
			const socket = new net.Socket();
			try {
				socket.connect(9, "127.0.0.1");
				await once(socket, "connect");
			} finally { socket.destroy(); }
		});
		await expectMiss(() => lookup("localhost"));
		await expectMiss(() => resolve4("example.invalid"));
		await expectMiss(() => new Resolver().resolveTxt("example.invalid"));
		await expectMiss(() => new Promise((resolve, reject) => {
			dns.resolve4("example.invalid", (error, addresses) => error ? reject(error) : resolve(addresses));
		}));
		assert.equal(original.mock.callCount(), recordingCalls, "offline replay must not reach the provider");
	} finally { restoreOffline(); }
});

test("provenance checks reject draft inputs, unmarked or draft artifacts, and artifact symlinks", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-research-provenance-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const output = claimOutput(join(directory, "output"), "draft");
	const alias = join(directory, "alias");
	symlinkSync(output, alias, "junction");
	assert.throws(() => claimOutput(alias, "final"), /output provenance differs/u);
	const cassette = join(output, "private.json");
	new Replay(cassette, true, "draft").save();
	assert.throws(() => new Replay(join(alias, "private.json"), true, "final"), /cassette provenance/u);
	const symlink = join(directory, "alias.json");
	symlinkSync(cassette, symlink);
	assert.throws(() => new Replay(symlink, false, "draft"), /must not be a symlink/u);
	const unmarked = join(directory, "unmarked");
	mkdirSync(unmarked);
	writeFileSync(join(unmarked, "responses.json"), '{"records":{}}');
	assert.throws(() => claimOutput(unmarked, "final"), /output has no provenance/u);
	assert.throws(() => new Replay(join(unmarked, "responses.json"), false, "final"), /cassette provenance/u);
	const draftInputs = join(directory, "inputs-draft");
	mkdirSync(draftInputs);
	const inputAlias = join(directory, "inputs");
	symlinkSync(draftInputs, inputAlias, "junction");
	assert.throws(() => approvedInput(inputAlias, "final"), /Use --draft/u);
});

test("Parallel recordings omit session attribution and replay in a new model session", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-parallel-replay-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "responses.json");
	const call = (id: number, session: string, model: string) => ({
		method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: {
			name: "web_search", arguments: { objective: "unit test", session_id: session, model_name: model },
		} }),
	});
	let sent: Record<string, unknown> | undefined;
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		sent = (await new Request(input, init).json()).params.arguments;
		return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: { results: [{ title: "Unit test" }] } } });
	});
	const writer = new Replay(path, true, "draft");
	const restoreLive = writer.install("model");
	try {
		await retrieve(() => fetch("https://search.parallel.ai/mcp", call(1, "session-1", "model-1")));
		writer.save();
	} finally { restoreLive(); }
	assert.ok(sent);
	assert.equal(sent.objective, "unit test");
	assert.ok(!("session_id" in sent || "model_name" in sent), "session attribution must not reach Parallel");

	const restoreOffline = new Replay(path, false, "draft").install();
	try {
		const response = await fetch("https://search.parallel.ai/mcp", call(2, "session-2", "model-2"));
		assert.deepEqual((await response.json()).result.structuredContent.results, [{ title: "Unit test" }]);
	} finally { restoreOffline(); }
});

test("Sourcegraph captures request and body failures and replays their exact GET keys", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-sourcegraph-replay-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "responses.json");
	const url = (query: string) => new URL("https://sourcegraph.com/.api/search/stream?q=" + encodeURIComponent(query));
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const { url } = new Request(input, init);
		if (new URL(url).searchParams.get("q") === "test request") throw new TypeError("Raw transport diagnostic");
		return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("Raw body diagnostic")); } }));
	});
	const writer = new Replay(path, true, "draft");
	const restoreLive = writer.install("model");
	try {
		await assert.rejects(retrieve(() => fetch(url("test request"))), /transport network \(request\)/u);
		const response = await retrieve(() => fetch(url("test body")));
		await assert.rejects(response.text(), /transport network \(body\)/u);
		writer.save();
	} finally { restoreLive(); }
	assert.doesNotMatch(readFileSync(path, "utf8"), /test request|test body|Raw .* diagnostic/u);

	const reader = new Replay(path, false, "draft");
	const restoreOffline = reader.install();
	try {
		await assert.rejects(fetch(url("test request")), /transport network \(request\)/u);
		const response = await fetch(url("test body"));
		await assert.rejects(response.text(), /transport network \(body\)/u);
		assert.equal(reader.misses.length, 0, "recorded transport failures are not missing evidence");
		await assert.rejects(fetch(url("other key")), /Replay miss/u);
	} finally { restoreOffline(); }
});

test("relative Exa and Parallel dates replay across clocks without modifying outgoing filters", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-recency-replay-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "responses.json");
	let clock = "2030-05-13T18:14:06.304Z";
	t.mock.method(Date, "now", () => Date.parse(clock));
	const exaUrl = "https://mcp.exa.ai/mcp?tools=web_search_advanced_exa";
	const parallelUrl = "https://search.parallel.ai/mcp";
	const makeCall = (name: string, date: string): RequestInit => ({
		method: "POST",
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
			name, arguments: { query: "unit test", ...(name === "web_search_advanced_exa" ? { startPublishedDate: date } : {}) },
		} }),
		...(name === "web_search" ? { headers: { "x-parallel-search-config":
			JSON.stringify({ advanced_settings: { source_policy: { after_date: date, include_domains: ["example.org"] } } }),
		} } : {}),
	});
	const cases = [
		{ request: (date: string) => fetch(exaUrl, makeCall("web_search_advanced_exa", date)),
			recorded: "2030-05-06T18:14:06.304Z", matching: "2030-06-14T03:11:14.111Z", different: "2030-06-20T03:11:14.111Z" },
		{ request: (date: string) => fetch(parallelUrl, makeCall("web_search", date)),
			recorded: "2030-04-12", matching: "2030-05-21", different: "2030-05-24" },
		{ request: (date: string) => fetch(exaUrl, makeCall("web_search_advanced_exa", date)),
			recorded: "1990-03-20T12:30:00.000Z", matching: "1990-03-20T12:30:00.000Z", different: "1990-03-21T12:30:00.000Z" },
	];
	t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		const policy = request.headers.get("x-parallel-search-config");
		const text = policy ? JSON.parse(policy).advanced_settings.source_policy.after_date : (await request.json()).params.arguments.startPublishedDate;
		return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
	});
	const writer = new Replay(path, true, "draft");
	const restoreLive = writer.install("model");
	try {
		for (const { request, recorded } of cases) await retrieve(() => request(recorded));
		writer.save();
	} finally { restoreLive(); }

	clock = "2030-06-21T03:11:14.111Z";
	const restoreOffline = new Replay(path, false, "draft").install();
	try {
		for (const { request, recorded, matching, different } of cases) {
			const response = await request(matching);
			assert.equal((await response.json()).result.content[0].text, recorded);
			await assert.rejects(request(different), /Replay miss/u);
		}
	} finally { restoreOffline(); }
});

test("recorded page bodies keep query strings so URL identity checks still match", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "pi-jina-replay-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, "responses.json");
	const page = "https://news.example/item?id=42";
	t.mock.method(globalThis, "fetch", async () => Response.json({ data: { url: page, content: "Recorded page" } }));
	const writer = new Replay(path, true, "draft");
	const restoreLive = writer.install("model");
	try {
		const live = await retrieve(() => fetch("https://r.jina.ai/" + page));
		assert.equal((await live.json()).data.url, page);
		writer.save();
	} finally { restoreLive(); }
	const restoreOffline = new Replay(path, false, "draft").install();
	try {
		assert.equal((await (await fetch("https://r.jina.ai/" + page)).json()).data.url, page);
	} finally { restoreOffline(); }
});
