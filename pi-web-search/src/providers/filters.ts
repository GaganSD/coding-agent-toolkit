import { domainToASCII } from "node:url";
import type { StreamResult } from "./types.ts";

export const RECENCIES = ["day", "week", "month", "year"] as const;
export type Recency = (typeof RECENCIES)[number];
export const MAX_DOMAINS = 10;
export interface WebFilters {
	recency?: Recency;
	domains?: string[];
}

export function recencyStart(recency: Recency): string {
	const days = { day: 1, week: 7, month: 31, year: 365 };
	return new Date(Date.now() - days[recency] * 86_400_000).toISOString();
}

/** Normalize a hostname as supplied in a search-level domain policy. */
export function normalizeDomain(value: string): string | undefined {
	const trimmed = value.trim().toLowerCase().replace(/\.$/u, "");
	const excluded = trimmed.startsWith("-");
	const input = excluded ? trimmed.slice(1) : trimmed;
	if (!input || /[\s/\\:@?#%]/u.test(input)) return;
	const host = domainToASCII(input);
	if (!host || host.length > 253 || host.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) return;
	return (excluded ? "-" : "") + host;
}

export function domainPolicy(domains: readonly string[] = []): { includes: string[]; excludes: string[] } {
	const includes: string[] = [];
	const excludes: string[] = [];
	for (const domain of domains) {
		if (domain.startsWith("-")) excludes.push(domain.slice(1));
		else includes.push(domain);
	}
	return { includes, excludes };
}

export function domainMatcher(domains: readonly string[]): (value?: string) => boolean {
	const { includes, excludes } = domainPolicy(domains);
	return (value) => {
		if (!value) return false;
		try {
			const url = new URL(value);
			if (url.protocol !== "http:" && url.protocol !== "https:") return false;
			const host = url.hostname.replace(/\.$/u, "");
			const matches = (domain: string) => host === domain || host.endsWith("." + domain);
			return !excludes.some(matches) && (includes.length === 0 || includes.some(matches));
		} catch { return false; }
	};
}

export function applyDomainFilter(result: StreamResult, domains?: string[]): StreamResult {
	if (!domains?.length) return result;
	const allows = domainMatcher(domains);
	const searchResults = result.searchResults?.filter((hit) => allows(hit.url));
	// Unbound provider summaries may mention blocked sources. ChatGPT marks
	// individual answer passages with citations, so retain only allowed passages.
	const text = result.providerKind === "openai"
		? [...new Set(searchResults?.flatMap((hit) => hit.citedText ? [hit.citedText] : []))].join("\n\n") : "";
	return {
		...result,
		text,
		searchResults,
		sources: result.sources?.filter((source) => allows(source.url)),
	};
}
