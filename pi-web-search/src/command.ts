import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadPanel, loadSummary } from "./lazy.ts";
import { hasChatGptLogin } from "./providers/chatgpt-login.ts";
import { resolveSettings } from "./providers/config.ts";

export const WEB_SEARCH_USAGE = "Usage: /web-search (opens settings, including Status).";
export const WEB_SEARCH_COMMAND = "web-search";

type CommandContext = Pick<ExtensionCommandContext, "mode" | "hasUI" | "ui" | "modelRegistry" | "signal">;

export async function handleWebSearchCommand(
	args: string,
	ctx: CommandContext,
	pi: Pick<ExtensionAPI, "sendMessage">,
): Promise<void> {
	const action = args.trim();
	const interactive = ctx.mode === "tui" && ctx.hasUI;
	let report: string;
	let tone: "info" | "error" = "info";
	try {
		if (!action && interactive) {
			const { openWebSearchPanel } = await loadPanel();
			await openWebSearchPanel(ctx, "web");
			return;
		}
		report = !action ? await buildSettingsReport(ctx.modelRegistry) : WEB_SEARCH_USAGE;
	} catch {
		tone = "error";
		const config = await resolveSettings();
		report = "error" in config ? configError(config.error) : "✕ Couldn't open search settings.";
	}
	if (interactive) ctx.ui.notify(report, tone);
	else pi.sendMessage({ customType: WEB_SEARCH_COMMAND, content: report, display: true });
}

function configError(error: { configPath: string; issue?: { summary: string } }) {
	return `✕ ${error.configPath}: ${error.issue?.summary ?? "couldn't read settings"}. Open /web-search in the terminal UI to fix it.`;
}

export async function buildSettingsReport(registry?: CommandContext["modelRegistry"]): Promise<string> {
	const [{ summaryText }, config] = await Promise.all([loadSummary(), resolveSettings()]);
	if ("error" in config) return `Web search\n${configError(config.error)}`;
	return `${summaryText(config, hasChatGptLogin(registry))}\nOpen /web-search in the terminal UI to change these.`;
}
