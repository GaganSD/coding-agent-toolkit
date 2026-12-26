import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerAskSettingsCommand } from "../src/ask-settings-command.ts";

function plainTheme() {
	return {
		fg(_color: string, text: string) { return text; },
		bg(_color: string, text: string) { return text; },
		bold(text: string) { return text; },
		style(text: string) { return text; },
	};
}

test("/ask-settings opens the settings overlay in TUI mode", async (t) => {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-ask-command-"));
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(async () => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await rm(agentDir, { force: true, recursive: true });
	});

	const commands = new Map<
		string,
		{ handler: (args: string, ctx: any) => Promise<void> }
	>();
	registerAskSettingsCommand({
		registerCommand(
			name: string,
			command: { handler: (args: string, ctx: any) => Promise<void> }
		) {
			commands.set(name, command);
		},
	} as never);

	assert(commands.has("ask-settings"));

	const customCalls: Array<{ options: { overlay?: boolean }; lines: string[] }> = [];
	await commands.get("ask-settings")?.handler("", {
		mode: "tui",
		ui: {
			custom(callback: any, options: { overlay?: boolean }) {
				const done = () => {
					// test callback intentionally unused
				};
				const tui = {
					terminal: { rows: 30 },
					requestRender() {
						// test render hook intentionally unused
					},
				};
				const component = callback(tui, plainTheme(), undefined, done);
				customCalls.push({ options, lines: component.render(72) });
				return Promise.resolve();
			},
		},
	});

	assert.equal(customCalls.length, 1);
	assert.equal(customCalls[0]?.options.overlay, true);
	assert.match(customCalls[0]?.lines.join("\n") ?? "", /Live settings/);
});

test("/ask-settings notifies outside TUI instead of opening custom UI", async () => {
	const commands = new Map<
		string,
		{ handler: (args: string, ctx: any) => Promise<void> }
	>();
	registerAskSettingsCommand({
		registerCommand(
			name: string,
			command: { handler: (args: string, ctx: any) => Promise<void> }
		) {
			commands.set(name, command);
		},
	} as never);

	const notifications: Array<{ message: string; type: string }> = [];
	let customOpened = false;
	await commands.get("ask-settings")?.handler("", {
		mode: "rpc",
		ui: {
			custom() {
				customOpened = true;
			},
			notify(message: string, type: string) {
				notifications.push({ message, type });
			},
		},
	});

	assert.equal(customOpened, false);
	assert.deepEqual(notifications, [
		{
			message: "/ask-settings requires interactive TUI mode.",
			type: "error",
		},
	]);
});
