import { CREDENTIAL_PROVIDER_IDS } from "../env.ts";
import type { ResolvedSettings } from "../providers/config.ts";
import { accountState } from "./accounts.ts";
import { providerName } from "./provider-names.ts";
import { labels } from "./rows.ts";

/** Current setup as label/value pairs, shared by the panel's Status row and headless `/web-search`. */
export function settingsSummary(config: ResolvedSettings): [string, string][] {
	const { enabled, provider, model } = config.classifier;
	const names = (ids: readonly string[]) => ids.map((id) => providerName[id as keyof typeof providerName]).join(", ") || "None";
	// One credential read per provider; each accountState call reads auth.json.
	const connected = CREDENTIAL_PROVIDER_IDS.filter((id) => accountState(id).source);
	const missing = CREDENTIAL_PROVIDER_IDS.filter((id) => !connected.includes(id));
	return [
		[labels.enabled, config.enabled ? "On" : "Off"],
		[labels.web, providerName[config.web.provider]],
		[labels.fallback, config.web.fallback.filter((id) => id !== config.web.provider).map((id) => providerName[id]).join(" → ") || "None"],
		[labels.code, [...new Set([config.code.provider, ...config.code.fallback])].map((kind) => providerName[kind]).join(" → ")],
		[labels.thorough, config.researchEnabled ? "On" : "Off"],
		...(config.offTopicFallback ? [["Off-topic fallback", "On"] as [string, string]] : []),
		[labels.classifier, (enabled || config.offTopicFallback) && provider && model ? `${provider}/${model}` : "None"],
		["Connected", names(connected)],
		["No key", names(missing)],
		["Brave mode", config.brave?.mode === "web" ? "Web search" : "LLM Context"],
	];
}

export function summaryText(config: ResolvedSettings): string {
	const rows = settingsSummary(config);
	const width = Math.max(...rows.map(([label]) => label.length));
	return ["Web search", ...rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`)].join("\n");
}
