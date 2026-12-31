import { CREDENTIAL_PROVIDER_IDS } from "../env.ts";
import type { EvidenceProvider } from "../providers/types.ts";

export const providerName: Record<EvidenceProvider, string> = {
	exa: "Exa", parallel: "Parallel", grep: "grep.app", sourcegraph: "Sourcegraph",
	github: "GitHub", brave: "Brave", context7: "Context7", openai: "ChatGPT",
	jina: "Jina", local: "Local",
};

/** Every provider with an account, in the alphabetical order they are always shown. */
export const ACCOUNT_IDS = [...CREDENTIAL_PROVIDER_IDS, "openai" as const]
	.sort((a, b) => providerName[a].localeCompare(providerName[b], "en"));
