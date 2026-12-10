import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { resolveSettings } from "./providers/config.ts";
import { providerName } from "./ui/provider-names.ts";

export const WEB_SEARCH_USAGE = "Usage: /web-search [status]. Change settings in the /web-search panel.";
export const WEB_SEARCH_COMMAND = "web-search";

export function webSearchCompletions(prefix: string): { value: string; label: string }[] {
	return "status".startsWith(prefix.trimStart()) ? [{ value: "status", label: "status" }] : [];
}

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
			const { openWebSearchPanel } = await import("./ui/panel.ts");
			await openWebSearchPanel(ctx, "enabled");
			return;
		}
		report = !action || action === "status" ? await buildSettingsReport() : WEB_SEARCH_USAGE;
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

export async function buildSettingsReport(): Promise<string> {
	const [{ accountsSummary }, config] = await Promise.all([import("./ui/accounts.ts"), resolveSettings()]);
	if ("error" in config) return `Web search\n${configError(config.error)}`;
	const { enabled, provider, model } = config.classifier;
	return [
		"Web search",
		`Search tool  ${config.enabled ? "On" : "Off"}`,
		`Web     ${providerName[config.web.provider]}`,
		`Backup  ${config.web.fallback.filter((id) => id !== config.web.provider).map((id) => providerName[id]).join(" → ") || "None"}`,
		`Code    ${[...new Set([config.code.provider, ...config.code.fallback])].map((kind) => providerName[kind]).join(" → ")}`,
		`Multi-source  ${config.researchEnabled ? "On" : "Off"}     Classifier  ${(enabled || config.offTopicFallback) && provider && model ? `${provider}/${model}` : "None"}`,
		...(config.offTopicFallback ? ["Fast web off-topic fallback  On"] : []),
		"",
		accountsSummary(),
		`Brave endpoint  ${config.brave?.mode === "web" ? "Web search" : "LLM Context"}`,
		"Open /web-search in the terminal UI to change these.",
	].join("\n");
}
