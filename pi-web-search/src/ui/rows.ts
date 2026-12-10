import { providerName } from "./provider-names.ts";
import type { PanelRow } from "./panel.ts";

export const labels: Record<PanelRow, string> = {
	enabled: "Search tool", web: "Main Search Provider", fallback: "Backup Search Provider(s)", code: "Code Provider(s)", thorough: "Multi-source", results: "Results",
	...providerName, classifier: "Classifier",
};

export const descriptions: Partial<Record<PanelRow, string>> = {
	enabled: "Turns the search tool on or off without changing your other settings.",
	web: "Searches the web first.", fallback: "Tried in numbered order when the main search provider errors or is rate limited.",
	code: "Search public repositories. Use Edit backups to change the order.",
	thorough: "Lets the model ask up to two sources at once for harder questions. Slower, more complete.",
	results: "Maximum number of results returned per search.",
	classifier: "Ranks multi-source results and hides unsafe ones. Billed to that provider’s account.",
};

export const sections: Partial<Record<PanelRow, string>> = { web: "Search", exa: "Accounts", classifier: "Ranking", enabled: "Tool" };
/** Sections that start a separate group, drawn under a full-width rule. */
export const ruledSections = new Set(["Tool"]);

/** Extra words for search, never shown. */
export const aliases: Partial<Record<PanelRow, string>> = {
	enabled: "toggle on off disable enable",
	web: "web search main primary provider",
	fallback: "backup fallbacks order chain web",
	code: "code search repository repositories backups",
	thorough: "multi source research deep",
	results: "max maximum count",
	classifier: "ranking rank judgment classifier model",
	exa: "account key credential",
	parallel: "account key credential",
	github: "account key token credential",
	brave: "account key credential",
	context7: "account key credential",
};
