import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebSearchPanel } from "../src/ui/panel.ts";
import { bindings, plainTheme, terminal } from "./fixtures/panel.ts";

import {
	disableStoredCredentials,
	enableStoredCredentials,
} from "../src/env.ts";
import webSearchExtension from "../src/index.ts";
import { CONFIG_PATH_ENV_VAR } from "../src/providers/config.ts";

interface Command {
	handler: (args: string, ctx: CommandCtx) => Promise<void>;
	getArgumentCompletions: (prefix: string) => Array<{ value: string }>;
}

interface Harness extends Command {
	messages: Array<{ customType: string; content: string }>;
	dir: string;
}

interface CommandCtx {
	mode?: "tui" | "print";
	hasUI: boolean;
	ui: {
		notify: (message: string) => void;
		custom?: (factory: (tui: typeof terminal, theme: typeof plainTheme, keys: ReturnType<typeof bindings>, done: () => void) => WebSearchPanel) => Promise<void>;
		theme?: typeof plainTheme;
	};
	modelRegistry?: {
		getModelsOfType?: (type: string) => Array<{ provider: string; id: string }>;
		getAvailableOfType?: () => Promise<Array<{ provider: string; id: string }>>;
		getProviderAuthStatus?: (provider: string) => { configured: boolean };
		findOfType?: (type: string, provider: string, id: string) => { provider: string; id: string } | undefined;
	};
}

async function withCommand(
	run: (harness: Harness) => Promise<void>,
	storedAuth: unknown = {},
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi-web-search-command-"));
	const previous = process.env[CONFIG_PATH_ENV_VAR];
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env[CONFIG_PATH_ENV_VAR] = join(dir, "web-search.json");
	process.env.PI_CODING_AGENT_DIR = dir;
	await writeFile(join(dir, "auth.json"), JSON.stringify(storedAuth));
	const messages: Harness["messages"] = [];
	const commands: Array<{ name: string } & Command> = [];
	webSearchExtension({
		on: () => () => {},
		registerMcpServer: () => {},
		sendMessage: (message: Harness["messages"][number]) => messages.push(message),
		registerTool: () => {},
		registerCommand: (name: string, options: Command) => { commands.push({ name, ...options }); },
	} as never);
	enableStoredCredentials(join(dir, "auth.json"));
	try {
		const command = commands.find((entry) => entry.name === "web-search");
		assert.ok(command);
		await run({ ...command, messages, dir });
	} finally {
		disableStoredCredentials();
		if (previous === undefined) delete process.env[CONFIG_PATH_ENV_VAR];
		else process.env[CONFIG_PATH_ENV_VAR] = previous;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(dir, { recursive: true, force: true });
	}
}

test("the registered command completes subcommands and provider names, not key arguments", () => withCommand(async ({ getArgumentCompletions }) => {
	const values = (prefix: string) => getArgumentCompletions(prefix).map(({ value }) => value);
	assert.deepEqual(values(""), ["status", "provider", "classifier", "on", "off"]);
	assert.deepEqual(values("pro"), ["provider"]);
	assert.deepEqual(values("provider "), ["exa", "parallel", "grep", "sourcegraph", "github", "brave", "context7"]);
	assert.deepEqual(values("provider github "), []);
	assert.deepEqual(values("classifier "), ["none"]);
}));

test("one custom panel opens Accounts first, then Search, and honors subcommand focus", async () => {
	await withCommand(async ({ handler }) => {
		const focused: string[] = [];
		const ctx: CommandCtx = { mode: "tui", hasUI: true, ui: {
			theme: plainTheme, notify: () => assert.fail("unexpected notification"),
			custom: async (factory) => {
				const panel = factory(terminal, plainTheme, bindings(), () => {});
				const marked = /^│\s+› (Web search|Code search|Exa|Parallel|Classifier)\b/m.exec(panel.render(88).join("\n"));
				assert.ok(marked, "the focused setting is visible");
				focused.push(marked[1]);
				await panel.handleInput("\x1b");
			},
		} };
		for (const args of ["", "", "provider", "provider exa", "provider parallel", "provider grep", "classifier"]) await handler(args, ctx);
		assert.deepEqual(focused, ["Exa", "Web search", "Exa", "Exa", "Parallel", "Code search", "Classifier"]);
	});
});

test("a remove argument is usage and does not change auth.json", async () => {
	await withCommand(async ({ handler, dir, messages }) => {
		await handler("provider parallel remove", {
			hasUI: false,
			ui: { notify: () => { throw new Error("headless"); } },
		});
		const auth = JSON.parse(await readFile(join(dir, "auth.json"), "utf8"));
		assert.deepEqual(auth.parallel, { type: "api_key", key: "keep-parallel" });
		assert.match(messages[0]?.content ?? "", /^Usage: \/web-search/);
	}, { parallel: { type: "api_key", key: "keep-parallel" } });
});

test("a pasted key is neither echoed nor stored as a command argument", async () => {
	await withCommand(async ({ handler, dir }) => {
		for (const args of ["pasted-secret", "provider exa pasted-secret"]) {
			let report = "";
			await handler(args, {
				mode: "tui", hasUI: true,
				ui: { notify: (message) => { report = message; } },
			});
			assert.match(report, /^Usage: \/web-search/);
			assert.doesNotMatch(report, /pasted-secret/);
			assert.deepEqual(JSON.parse(await readFile(join(dir, "auth.json"), "utf8")), {});
		}
	});
});

test("status and the default command have the concise print summary", async () => {
	await withCommand(async ({ handler, messages }) => {
		for (const args of ["", "status"]) await handler(args, {
			mode: "print", hasUI: false, ui: { notify: () => assert.fail("not interactive") },
		});
		assert.equal(messages.length, 2);
		assert.equal(messages[0].content, messages[1].content);
		assert.equal(messages[0].content, [
			"Web search", "Web     Exa", "Backup  Parallel", "Code    grep.app → Sourcegraph → GitHub",
			"Multi-source  Off     Classifier  None", "", "Exa ○  Parallel ○  GitHub ○  Brave ○  Context7 ○",
			"Brave endpoint  LLM Context",
			"Open /web-search in the terminal UI to change these.",
		].join("\n"));
	});
});

test("pinning a classifier without credentials keeps Thorough off and gives the login step", async () => {
	await withCommand(async ({ handler }) => {
		let report = "";
		await handler("classifier opencode/jev-1.13", {
			mode: "tui", hasUI: true, ui: { notify: (message) => { report = message; } },
			modelRegistry: { getProviderAuthStatus: () => ({ configured: false }) },
		});
		assert.match(report, /✓ Saved — applies to the next search/);
		assert.match(report, /▲ Turn on Multi-source to use it/);
		assert.match(report, /▲ Run \/login opencode to use this/);
		assert.doesNotMatch(report, /\/reload/);
	});
});

test("enabling Thorough shows login for the default classifier selected by the command", async () => {
	await withCommand(async ({ handler, dir }) => {
		let report = "", checked = "";
		await handler("on", {
			mode: "tui", hasUI: true, ui: { notify: (message) => { report = message; } },
			modelRegistry: { getAvailableOfType: async () => [], getProviderAuthStatus: (provider: string) => { checked = provider; return { configured: false }; } },
		});
		const config = JSON.parse(await readFile(join(dir, "web-search.json"), "utf8"));
		assert.equal(config.research.enabled, true);
		assert.equal(checked, "vercel-ai-gateway");
		assert.match(report, /▲ Run \/login vercel-ai-gateway to use this/);
		assert.doesNotMatch(report, /Turn on Multi-source/);
	});
});
