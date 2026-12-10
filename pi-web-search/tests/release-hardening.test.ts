import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { availableClassifiers } from "../src/index.ts";
import { configureJudgment } from "../src/providers/config.ts";
import { getJson, getText, postJson, postSseJson } from "../src/providers/http.ts";
import { createMcpClient } from "../src/providers/mcp.ts";

async function listen(server: Server): Promise<string> {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
	server.closeAllConnections();
	await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("fixed provider requests never follow redirects with keys, queries, or MCP sessions", async (t) => {
	let leakedRequests = 0;
	const destination = createServer((_req, res) => { leakedRequests++; res.end("{}"); });
	const target = await listen(destination);
	t.after(() => close(destination));
	const origin = createServer((req, res) => {
		req.resume();
		if (req.url === "/mcp" && req.method === "POST") {
			res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "synthetic-session" });
			res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } }));
		} else {
			res.writeHead(307, { Location: target });
			res.end();
		}
	});
	const url = await listen(origin);
	t.after(() => close(origin));
	const headers = { "x-api-key": "synthetic-key", Authorization: "Bearer synthetic-token" };
	for (const request of [postJson, postSseJson, getJson, getText]) {
		await assert.rejects(request(url, { body: { query: "synthetic-query" }, headers, timeoutMs: 1000 }),
			(error: { code?: string }) => error.code === "network_error");
	}
	const client = createMcpClient({ url: `${url}/mcp`, headers, timeoutMs: 1000 });
	await client.initialize();
	await assert.rejects(client.close(), (error: { code?: string }) => error.code === "network_error");
	assert.equal(leakedRequests, 0);
});

test("classifier discovery bounds a signal-ignoring auth resolver", async () => {
	let observed: AbortSignal | undefined;
	const started = Date.now();
	await assert.rejects(availableClassifiers({
		getAvailableOfType: (_type: string, _provider: string | undefined, options: { signal: AbortSignal }) => {
			observed = options.signal;
			return new Promise(() => {});
		},
	} as never, undefined, 20), /Settings did not change.*Open \/web-search and select Classifier/);
	assert.equal(observed?.aborted, true);
	assert.ok(Date.now() - started < 2000);
});

test("classifier discovery respects cancellation before it probes auth", async () => {
	const controller = new AbortController();
	controller.abort();
	let called = false;
	await assert.rejects(availableClassifiers({
		getAvailableOfType: async () => { called = true; return []; },
	} as never, controller.signal), /discovery failed or stopped/);
	assert.equal(called, false);
});

test("enabling an existing classifier pin does not discover or change providers", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-classifier-pin-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "web-search.json");
	await writeFile(path, JSON.stringify({ classifier: { enabled: false, provider: "openrouter", model: "~typesafe/jev-latest" } }));
	const previous = process.env.PI_WEB_SEARCH_CONFIG;
	process.env.PI_WEB_SEARCH_CONFIG = path;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_WEB_SEARCH_CONFIG;
		else process.env.PI_WEB_SEARCH_CONFIG = previous;
	});
	await configureJudgment("on", () => { throw new Error("must not discover"); });
	assert.deepEqual(JSON.parse(await readFile(path, "utf8")).classifier, {
		enabled: true, provider: "openrouter", model: "~typesafe/jev-latest",
	});
	await writeFile(path, "{}");
	await assert.rejects(configureJudgment("on", async () => { throw new Error("discovery failed"); }), /discovery failed/);
	assert.equal(await readFile(path, "utf8"), "{}", "failed discovery must not change configuration");
});
