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
	getArgumentCompletions?: (prefix: string) => Array<{ value: string }>;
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

test("the registered command offers no subcommands", () => withCommand(async ({ getArgumentCompletions }) => {
	assert.equal(getArgumentCompletions, undefined);
}));

test("the default command opens the panel on the first setting every time", async () => {
	await withCommand(async ({ handler }) => {
		const focused: string[] = [];
		const ctx: CommandCtx = { mode: "tui", hasUI: true, ui: {
			theme: plainTheme, notify: () => assert.fail("unexpected notification"),
			custom: async (factory) => {
				const panel = factory(terminal, plainTheme, bindings(), () => {});
				const marked = /^│\s+› (Main Search Provider)\b/m.exec(panel.render(88).join("\n"));
				assert.ok(marked, "the focused setting is visible");
				focused.push(marked[1]);
				await panel.handleInput("\x1b");
			},
		} };
		for (const args of ["", " "]) await handler(args, ctx);
		assert.deepEqual(focused, ["Main Search Provider", "Main Search Provider"]);
	});
});

test("unknown command arguments are redacted and leave config and auth untouched", async () => {
	const stored = { parallel: { type: "api_key", key: "keep-parallel" } };
	await withCommand(async ({ handler, dir }) => {
		const secrets = ["pasted-secret", "sk-abc/def", "abcd efgh"];
		for (const [args, secret] of [...secrets.map((secret) => [secret, secret]), ["status status-secret", "status-secret"]]) {
			let report = "";
			await handler(args, {
				mode: "tui", hasUI: true,
				ui: { notify: (message) => { report = message; } },
			});
			assert.match(report, /^Usage: \/web-search/);
			assert.ok(!report.includes(secret));
			assert.equal(await readFile(join(dir, "auth.json"), "utf8"), JSON.stringify(stored));
			await assert.rejects(readFile(join(dir, "web-search.json")), { code: "ENOENT" });
		}
	}, stored);
});

test("the default command prints the status summary outside the TUI", async () => {
	await withCommand(async ({ handler, messages }) => {
		await handler("", { mode: "print", hasUI: false, ui: { notify: () => assert.fail("not interactive") } });
		assert.equal(messages.length, 1);
		assert.equal(messages[0].content, [
			"Web search",
			"── Search",
			"Main Search Provider       Exa",
			"Backup Search Provider(s)  Parallel",
			"Code Provider(s)           grep.app → Sourcegraph → GitHub",
			"Multi-source               Off",
			"── Accounts",
			"Exa                        No key",
			"Parallel                   No key",
			"GitHub                     No key",
			"Brave                      No key",
			"Context7                   No key",
			"ChatGPT                    Not logged in",
			"── Ranking",
			"Classifier                 None",
			"── Tool",
			"Search tool                On",
			"Open /web-search in the terminal UI to change these.",
		].join("\n"));
	});
});

test("the summary reports a disabled search tool without changing its settings", () => withCommand(async ({ handler, dir, messages }) => {
	const path = join(dir, "web-search.json");
	const config = '{"enabled":false,"classifier":{"enabled":true}}';
	await writeFile(path, config);
	await handler("", { hasUI: false, ui: { notify: () => assert.fail("headless") } });
	assert.match(messages.at(-1)?.content ?? "", /Search tool\s+Off/);
	assert.equal(await readFile(path, "utf8"), config);
}));
