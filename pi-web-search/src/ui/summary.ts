import { CREDENTIAL_PROVIDER_IDS } from "../env.ts";
import type { ResolvedSettings } from "../providers/config.ts";
import { accountState } from "./accounts.ts";
import { providerName } from "./provider-names.ts";
import { labels } from "./rows.ts";

export type SummaryRow = { label: string; value: string; tone?: "success" | "dim" };
export type SummarySection = { title: string; rows: SummaryRow[] };

/** Current setup grouped like the panel, shared by the Status row and headless `/web-search`. */
export function settingsSummary(config: ResolvedSettings, chatgpt: boolean): SummarySection[] {
	const { enabled, provider, model } = config.classifier;
	const chain = (ids: readonly string[]) => ids.map((id) => providerName[id as keyof typeof providerName]).join(" → ") || "None";
	return [
		{ title: "Search", rows: [
			{ label: labels.web, value: providerName[config.web.provider] },
			{ label: labels.fallback, value: chain(config.web.fallback.filter((id) => id !== config.web.provider)) },
			{ label: labels.code, value: chain([...new Set([config.code.provider, ...config.code.fallback])]) },
			{ label: labels.thorough, value: config.researchEnabled ? "On" : "Off" },
		] },
		{ title: "Accounts", rows: [
			...CREDENTIAL_PROVIDER_IDS.map((id) => accountState(id).source
				? { label: providerName[id], value: "Connected", tone: "success" as const }
				: { label: providerName[id], value: "No key", tone: "dim" as const }),
			chatgpt ? { label: providerName.openai, value: "Connected", tone: "success" as const }
				: { label: providerName.openai, value: "Not logged in", tone: "dim" as const },
		] },
		{ title: "Ranking", rows: [
			{ label: labels.classifier, value: (enabled || config.offTopicFallback) && provider && model ? `${provider}/${model}` : "None" },
		] },
		{ title: "Tool", rows: [{ label: labels.enabled, value: config.enabled ? "On" : "Off" }] },
	];
}

export function summaryText(config: ResolvedSettings, chatgpt: boolean): string {
	const sections = settingsSummary(config, chatgpt);
	const width = Math.max(...sections.flatMap(({ rows }) => rows.map(({ label }) => label.length)));
	return ["Web search", ...sections.flatMap(({ title, rows }) => [
		`── ${title}`, ...rows.map(({ label, value }) => `${label.padEnd(width)}  ${value}`),
	])].join("\n");
}
