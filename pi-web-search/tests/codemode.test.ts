import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	createAgentSession, createCodemodeExtension, createMcpExtension, DefaultResourceLoader,
	ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Replay } from "./fixtures/offline/replay.ts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
// A public IP literal bypasses DNS; the HTTPS mock serves all pages in memory.
const urls = ["https://1.1.1.1/timeout", "https://1.1.1.1/combining", "https://1.1.1.1/examples"];
const passages = ["Timeout documentation passage.", "Signal composition documentation passage."];
const citation = "Search citation.";

test("Pi SDK search from codemode only", { timeout: 20000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-codemode-search-"));
	const configPath = join(root, "web-search.json");
	const prior = { agent: process.env.PI_CODING_AGENT_DIR, config: process.env.PI_WEB_SEARCH_CONFIG };
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.PI_WEB_SEARCH_CONFIG = configPath;
	const replay = new Replay();
	const restore = replay.installGuard();
	const pagesRead: string[] = [];
	const get = t.mock.method(https, "get", (url: URL, _options: unknown, respond: (response: Readable) => void) => {
		pagesRead.push(url.href);
		const passage = passages[urls.indexOf(url.href)];
		assert.ok(passage, `Unexpected URL read: ${url.href}`);
		respond(Object.assign(Readable.from([Buffer.from(passage)]), {
			statusCode: 200, headers: { "content-type": "text/plain" },
		}));
		return new EventEmitter();
	});
	syncBuiltinESMExports();
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		await writeFile(join(root, "auth.json"), "{}");
		await writeFile(configPath, JSON.stringify({ web: { provider: "parallel", fallback: [] }, fetch: { jinaFallback: false } }));
		const settingsManager = SettingsManager.inMemory({ defaultTools: ["search", "codemode"],
			codemode: { mode: "only" }, compaction: { enabled: false }, retry: { enabled: false } });
		const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
			additionalExtensionPaths: [packageRoot],
			extensionFactories: [createMcpExtension(), createCodemodeExtension()],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json") });
		const { session: activeSession } = await createAgentSession({ cwd: root, agentDir: root, resourceLoader: loader,
			settingsManager, modelRuntime, sessionManager: SessionManager.inMemory(root) });
		session = activeSession;
		await session.bindExtensions({});
		const { systemPromptOptions } = await session.extensionRunner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "fixture" }, { cwd: root, selectedTools: session.getActiveToolNames() },
		);
		const listing = systemPromptOptions.sections.codemode;
		assert.match(listing, /declare const tools: \{ search\(args:/u);
		assert.match(listing, /searchResults\?: Array<\{\s+citedText\?: string;/u);

		const codemode = session.agent.state.tools.find((tool) => tool.name === "codemode");
		assert.ok(codemode);
		let nextCall = 0;
		const run = async (code: string) => {
			const id = `fixture-code-${++nextCall}`;
			const args = { code };
			// Seed the tool call as in native-sdk.test.ts; no model credentials are needed.
			activeSession.sessionManager.appendMessage({ role: "assistant",
				content: [{ type: "toolCall", id, name: "codemode", arguments: args }],
				api: "openai-responses", provider: "openai", model: "fixture", usage: zeroUsage, stopReason: "toolUse", timestamp: Date.now() });
			activeSession.refreshContext();
			const result = await codemode.execute(id, args, AbortSignal.timeout(6000));
			assert.equal(result.isError ?? false, false, JSON.stringify(result.content));
			const output = result.content[1];
			assert.equal(output?.type, "text");
			return JSON.parse(output.text);
		};
		const evidence = (url: string) => ({ title: "Evidence", url, text: citation });

		await t.test("query and ref retain structured citations without fetching again", async () => {
			replay.use([{ transport: "parallel", query: "fixture question", evidence: [evidence(urls[0])] }]);
			const { resultId, hit, continued } = await run(`
const query = "fixture question";
const { resultId, searchResults: [hit] } = await tools.search({ query });
const { ref } = hit;
const read = await tools.search({ ref });
return { resultId, hit, continued: read.searchResults[0] };
`);
			assert.ok(resultId);
			assert.equal(hit.ref, `${resultId}:1`);
			for (const result of [hit, continued]) {
				assert.equal(result.url, urls[0]);
				assert.equal(result.citedText, citation);
				assert.equal(result.ref, hit.ref);
			}
			assert.equal(replay.attempts.filter(({ rpc }) => rpc === "tools/call").length, 1);
			assert.deepEqual(pagesRead, []);
			replay.assertClean();
		});

		await t.test("README and llms.txt script returns only two unique page passages", async () => {
			const readme = await readFile(join(packageRoot, "README.md"), "utf8");
			const use = readme.split(/^## /mu).find((section) => section.startsWith("Use\n"));
			assert.ok(use, "README should have a Use section");
			const example = /(```js\n([\s\S]*?)\n```)/u.exec(use);
			assert.ok(example);
			const [, block, code] = example;
			const llms = await readFile(join(packageRoot, "llms.txt"), "utf8");
			assert.ok(llms.includes(block), "both docs should show the same script");
			const queries = ["AbortSignal timeout", "AbortSignal any", "AbortController examples"];
			const searched: string[] = [];
			replay.use(queries.map((query, index) => ({
				transport: "parallel", query,
				evidence: (index < 2 ? [urls[0]] : urls.slice(1)).map(evidence),
				onRequest: () => { searched.push(query); },
			})));
			assert.deepEqual(await run(code), passages);
			assert.deepEqual(searched.sort(), [...queries].sort());
			assert.deepEqual(pagesRead.sort(), urls.slice(0, 2).sort());
			replay.assertClean();
		});
	} finally {
		if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
		get.mock.restore();
		restore();
		if (prior.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prior.agent;
		if (prior.config === undefined) delete process.env.PI_WEB_SEARCH_CONFIG;
		else process.env.PI_WEB_SEARCH_CONFIG = prior.config;
		await rm(root, { recursive: true, force: true });
	}
});
