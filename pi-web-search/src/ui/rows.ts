import { providerName } from "./provider-names.ts";
import type { PanelRow } from "./panel.ts";

export const labels: Record<PanelRow, string> = {
	enabled: "Search tool", web: "Main Search Provider", fallback: "Backup Search Provider(s)", code: "Code Provider(s)", thorough: "Multi-source", results: "Results",
	...providerName, openai: "ChatGPT plan search", classifier: "Classifier", status: "Status",
};

export const descriptions: Partial<Record<PanelRow, string>> = {
	enabled: "Turns the search tool on or off.",
	web: "Searches the web first.", fallback: "Used in order when the main provider fails or is rate limited.",
	code: "Searches public repositories. Reorder backups with Edit backups.",
	thorough: "Lets the model ask up to two sources at once. Slower, more complete.",
	results: "Maximum number of results returned per search.",
	openai: "Uses ChatGPT plan quota for fast web search, with Exa and Parallel as backups.",
	classifier: "Ranks multi-source results and hides unsafe ones. Billed to that provider’s account.",
	status: "Read-only summary of your settings.",
};

export const sections: Partial<Record<PanelRow, string>> = { web: "Search", exa: "Accounts", classifier: "Ranking", enabled: "Tool" };

/** Extra words for search, never shown. */
export const aliases: Partial<Record<PanelRow, string>> = {
	enabled: "toggle on off disable enable",
	web: "web search main primary provider",
	fallback: "backup fallbacks order chain web",
	code: "code search repository repositories backups",
	thorough: "multi source research deep",
	results: "max maximum count",
	openai: "openai codex subscription quota login hosted",
	classifier: "ranking rank judgment classifier model",
	status: "summary overview current setup",
	exa: "account key credential",
	parallel: "account key credential",
	github: "account key token credential",
	brave: "account key credential",
	context7: "account key credential",
};
