import { providerName } from "./provider-names.ts";
import type { PanelRow } from "./panel.ts";

export const labels: Record<PanelRow, string> = {
	enabled: "Search tool", web: "Web search", fallback: "Backup", code: "Code search", thorough: "Multi-source", results: "Results",
	...providerName, classifier: "Classifier",
};

export const descriptions: Partial<Record<PanelRow, string>> = {
	enabled: "Turns the search tool on or off without changing your other settings.",
	web: "First choice for web search.", fallback: "Tried in numbered order when web search errors or is rate limited.",
	code: "Searches public repositories. Use Edit backups to change the code backup order.",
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
	fallback: "backup fallbacks order chain",
	code: "code repository repositories backups",
	thorough: "multi source research deep",
	results: "max maximum count",
	classifier: "ranking rank judgment classifier model",
	exa: "account key credential",
	parallel: "account key credential",
	github: "account key token credential",
	brave: "account key credential",
	context7: "account key credential",
};
