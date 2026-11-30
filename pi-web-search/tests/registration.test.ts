import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TSchema } from "@earendil-works/pi-ai";
import { SearchOutputSchema } from "../src/format.ts";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CREDENTIAL_ENV_ALIASES, disableStoredCredentials, enableStoredCredentials } from "../src/env.ts";
import webSearchExtension, { assertSupportedPiVersion } from "../src/index.ts";
import { CONFIG_PATH_ENV_VAR } from "../src/providers/config.ts";

test("host version gate rejects older and malformed versions, without fallback", () => {
	for (const version of ["0.85.1", "0.98.99", "0.99.0-preview", "v0.98.0", "unknown", "", "0.99", "00.99.0"]) {
		assert.throws(() => assertSupportedPiVersion(version), /requires Pi >=0.99.0/);
	}
	for (const version of ["0.99.0", "0.99.1", "0.99.0+build.1", "0.100.0", "0.100.0-preview", "1.0.0"]) {
		assert.doesNotThrow(() => assertSupportedPiVersion(version));
	}
});

interface RegisteredTool {
	exposure?: string;
	name: string;
	reachesTools?: (input: Record<string, unknown>) => string[] | "all";
	outputSchema?: TSchema;
	namespace?: { name: string; description?: string };
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}

interface RegisteredCommand {
	name: string;
	handler: (
		args: string,
		ctx: { mode?: "tui"; hasUI: boolean; ui: { notify: (message: string) => void }; modelRegistry?: ExtensionContext["modelRegistry"] },
	) => Promise<void>;
}

interface Registration {
	tools: RegisteredTool[];
	commands: RegisteredCommand[];
	messages: Array<{ customType: string; content: string; display: boolean }>;
	servers: Array<{ name: string; config: { url: string; exposure: string; headers?: Record<string, string> } }>;
}

/**
 * Loads the extension against a temporary config path, so the operator's real
 * web-search.json can never change the registered tool set.
 */
async function loadExtension(
	config: string | undefined,
	run: (registration: Registration, dir: string) => Promise<void> | void,
	storedAuth?: unknown,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi-web-search-register-"));
	const configPath = join(dir, "web-search.json");
	if (config !== undefined) {
		await writeFile(configPath, config, "utf-8");
	}
	if (storedAuth !== undefined) await writeFile(join(dir, "auth.json"), JSON.stringify(storedAuth));
	const previous = process.env[CONFIG_PATH_ENV_VAR];
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env[CONFIG_PATH_ENV_VAR] = configPath;
	process.env.PI_CODING_AGENT_DIR = dir;
	const tools: RegisteredTool[] = [];
	const commands: RegisteredCommand[] = [];
	const messages: Registration["messages"] = [];
	const servers: Registration["servers"] = [];
	const pi = {
		on: () => () => {},
		registerMcpServer: (name: string, config: Registration["servers"][number]["config"]) => servers.push({ name, config }),
		sendMessage: (message: Registration["messages"][number]) => messages.push(message),
		registerTool: (tool: RegisteredTool) => {
			tools.push(tool);
		},
		registerCommand: (name: string, options: Omit<RegisteredCommand, "name">) => {
			commands.push({ name, ...options });
		},
	};
	try {
		webSearchExtension(pi as never);
		await run({ tools, commands, messages, servers }, dir);
	} finally {
		disableStoredCredentials();
		if (previous === undefined) {
			delete process.env[CONFIG_PATH_ENV_VAR];
		} else {
			process.env[CONFIG_PATH_ENV_VAR] = previous;
		}
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(dir, { recursive: true, force: true });
	}
}

test("the search tool and settings command are available with no config", async () => {
	await loadExtension(undefined, ({ tools, commands }) => {
		const tool = tools.find(({ name }) => name === "search");
		assert.ok(tool, "search is discoverable without setup");
		assert.equal(tool.exposure ?? "direct", "direct");
		assert.ok(commands.some(({ name }) => name === "web-search"));
	});
});

test("all tools declare the modern Pi data and permission contracts", async () => {
	await loadExtension(JSON.stringify({ research: { enabled: true } }), ({ tools }) => {
		assert.equal(tools.length, 1);
		for (const tool of tools) {
			assert.deepEqual(tool.outputSchema, SearchOutputSchema);
			assert.equal(tool.namespace?.name, "search");
			assert.deepEqual(tool.annotations, {
				readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true,
			});
		}
	});
});

test("Parallel stays behind search even when selected or keyed", async () => {
	await loadExtension(JSON.stringify({ web: { provider: "parallel", fallback: [] } }), ({ tools, servers }) => {
		assert.deepEqual(servers, []);
		assert.equal(tools.length, 1);
		assert.equal(tools[0]?.reachesTools, undefined);
	}, { parallel: { type: "api_key", key: "stored-key" } });
});

test("the /web-search command reports presence without keys", async () => {
	await loadExtension(
		JSON.stringify({ research: { enabled: true } }),
		async ({ commands }, dir) => {
			await writeFile(
				join(dir, "auth.json"),
				JSON.stringify({ github: { type: "api_key", key: "gh-secret-value" } }),
				"utf-8",
			);
			enableStoredCredentials(join(dir, "auth.json"));
			// Snapshot the whole alias set so the operator's environment cannot
			// change which source the report attributes a credential to.
			const aliases = Object.values(CREDENTIAL_ENV_ALIASES).flat();
			const previous = new Map<string, string | undefined>();
			for (const name of aliases) {
				previous.set(name, process.env[name]);
				delete process.env[name];
			}
			process.env.PARALLEL_API_KEY = "parallel-secret-value";
			let report = "";
			try {
				const command = commands.find(
					(entry) => entry.name === "web-search",
				);
				assert.ok(command);
				await command.handler("status", {
					mode: "tui", hasUI: true,
					ui: {
						notify: (message) => {
							report = message;
						},
					},
				});
			} finally {
				for (const [name, value] of previous) {
					if (value === undefined) {
						delete process.env[name];
					} else {
						process.env[name] = value;
					}
				}
			}

			assert.match(report, /^Web search\n/);
			assert.match(report, /Multi-source {2}On {5}Classifier {2}None/);
			assert.match(report, /Exa ○ {2}Parallel ● Env {2}GitHub ● {2}Brave ○/);
			assert.doesNotMatch(report, /gh-secret-value/);
			assert.doesNotMatch(report, /parallel-secret-value/);
		},
	);
});

test("setup selects an explicit provider, preserves tuning/search settings, and never writes auth", async () => {
	const initial = { web: { provider: "parallel", fallback: [] }, timeoutMs: 3456,
		classifier: { safetyThreshold: 0.9, weights: { answers: 0.8 } } };
	const auth = { openrouter: { type: "api_key", key: "existing-harness-secret" } };
	await loadExtension(JSON.stringify(initial), async ({ commands }, dir) => {
		const authBefore = await readFile(join(dir, "auth.json"), "utf8");
		const pins = [
			{ provider: "typesafe", id: "jev-latest" },
			{ provider: "openrouter", id: "~typesafe/jev-latest" },
		];
		for (const pin of pins) {
			let report = "";
			await commands[0].handler(`classifier ${pin.provider}/${pin.id}`, { mode: "tui", hasUI: true, ui: { notify: (message) => { report = message; } } });
			const saved = JSON.parse(await readFile(join(dir, "web-search.json"), "utf8"));
			assert.deepEqual(saved.web, initial.web);
			assert.equal(saved.timeoutMs, initial.timeoutMs);
			assert.equal(saved.research, undefined);
			assert.deepEqual(saved.classifier, { ...initial.classifier, enabled: true, provider: pin.provider, model: pin.id });
			assert.match(report, /✓ Saved — applies to the next search\n▲ Turn on Multi-source to use it/);
			assert.doesNotMatch(report, /existing-harness-secret/);
		}
		const headless = { hasUI: false, ui: { notify: () => { throw new Error("headless"); } } };
		for (const args of ["classifier none", "off"]) {
			await commands[0].handler("classifier typesafe/jev-latest", headless);
			const enabled = JSON.parse(await readFile(join(dir, "web-search.json"), "utf8"));
			assert.equal(enabled.classifier.enabled, true);
			await commands[0].handler(args, headless);
			const saved = JSON.parse(await readFile(join(dir, "web-search.json"), "utf8"));
			assert.equal(saved.classifier.enabled, false);
			assert.equal(saved.research, undefined);
		}
		assert.equal(await readFile(join(dir, "auth.json"), "utf8"), authBefore);
		assert.deepEqual((await readdir(dir)).sort(), ["auth.json", "web-search.json"]);
	}, auth);
});

test("first-time headless setup creates the overridden config path without any keys", async () => {
	await loadExtension(undefined, async ({ commands, messages }, dir) => {
		const path = join(dir, "nested", "web-search.json");
		process.env[CONFIG_PATH_ENV_VAR] = path;
		await commands[0].handler("classifier openrouter/~typesafe/jev-latest", { hasUI: false, ui: { notify: () => { throw new Error("headless"); } } });
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
			classifier: { enabled: true, provider: "openrouter", model: "~typesafe/jev-latest" },
		});
		assert.equal(messages.length, 1);
		assert.match(messages[0].content, /✓ Saved — applies to the next search\n▲ Turn on Multi-source to use it/);
		assert.deepEqual(await readdir(dir), ["nested"]);
	});
});

test("setup refuses malformed config and unknown arguments without leaking their content", async () => {
	for (const config of ["{ broken", JSON.stringify({ unrelated: "private-config-value" })]) {
		await loadExtension(config, async ({ commands }, dir) => {
			let report = "";
			await commands[0].handler("classifier typesafe/jev-latest", { mode: "tui", hasUI: true, ui: { notify: (message) => { report = message; } } });
			assert.match(report, /✕ .*web-search\.json: .*Open \/web-search/);
			assert.equal(await readFile(join(dir, "web-search.json"), "utf8"), config);
			assert.doesNotMatch(report, /private-config-value/);
		});
	}
	await loadExtension("{}", async ({ commands }, dir) => {
		for (const leaked of ["accidentally-pasted-secret", "sk-abc/def", "abcd efgh"]) {
			let report = "";
			await commands[0].handler(leaked, { mode: "tui", hasUI: true, ui: { notify: (message) => { report = message; } } });
			assert.match(report, /^Usage:/);
			assert.equal(report.includes(leaked), false);
		}
		assert.equal(await readFile(join(dir, "web-search.json"), "utf8"), "{}");
	});
});
