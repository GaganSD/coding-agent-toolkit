import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { MAX_DOMAINS, RECENCIES, normalizeDomain, type WebFilters } from "./providers/filters.ts";
import { MAX_QUERY_CHARS, resolveSettings } from "./providers/config.ts";
import { sliceText } from "./evidence.ts";
import type { WebSearchDetails } from "./format.ts";
import { loadExecute } from "./lazy.ts";
import type { RunSearchOptions } from "./providers/index.ts";
import { providerError, searchAbortError } from "./providers/types.ts";
import { type SearchToolName, formatSearchError, isSearchArgumentError, searchDisabledError } from "./utils.ts";
import { searchReadRef, validateRefArgs } from "./search_read.ts";

export const SEARCH_SCOPES = ["web", "code", "both"] as const;
export const SEARCH_EFFORTS = ["fast", "thorough"] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];
export type SearchEffort = (typeof SEARCH_EFFORTS)[number];

function StringEnum<T extends readonly string[]>(values: T, options: { description: string }) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

const queryString = Type.String({ minLength: 1, maxLength: MAX_QUERY_CHARS });
export const SearchSchema = Type.Object({
	// Some tool-calling models prefer the first union variant and quote arrays when string comes first.
	query: Type.Optional(Type.Union([Type.Array(queryString, { minItems: 1, maxItems: 3 }), queryString], {
		description: "One query string or an actual JSON array of up to 3 separate query strings",
	})),
	recency: Type.Optional(StringEnum(RECENCIES, { description: "Limit web results by age" })),
	domains: Type.Optional(Type.Array(Type.String(), { maxItems: MAX_DOMAINS, description: "Web hostnames with subdomains; prefix - to exclude" })),
	scope: Type.Optional(StringEnum(SEARCH_SCOPES, { description: "Default web" })),
	urls: Type.Optional(Type.Array(Type.String(), {
		description: 'Fetch HTTP(S) pages: ["https://example.com"]',
		maxItems: 20,
	})),
	ref: Type.Optional(Type.String({
		minLength: 1,
		maxLength: 200,
		description: "List hits by result ID or read one by ID:index, e.g. abc123:1",
	})),
	find: Type.Optional(Type.String({
		minLength: 1,
		maxLength: 200,
		description: "Case-insensitive match within ref",
	})),
	cursor: Type.Optional(Type.String({
		minLength: 1, maxLength: 200,
		description: "Continue a ref read",
	})),
	effort: Type.Optional(StringEnum(SEARCH_EFFORTS, { description: "Default fast" })),
});

export type SearchInput = Static<typeof SearchSchema>;

const SEARCH_EXAMPLES = {
	query: { query: "weather forecast" },
	urls: { urls: ["https://example.com"] },
	ref: { ref: "abc123:1" },
	scope: { query: "weather forecast", scope: "web" },
	effort: { query: "weather forecast", effort: "fast" },
	recency: { query: "weather forecast", recency: "week" },
	domains: { query: "weather forecast", domains: ["example.com", "-blog.example.com"] },
	find: { ref: "abc123:1", find: "keyword" },
	cursor: { ref: "abc123:1", cursor: "pageToken" },
} satisfies Record<keyof SearchInput, SearchInput>;

const SEARCH_SELECTORS = ["query", "urls", "ref"] as const;
type SearchSelector = (typeof SEARCH_SELECTORS)[number];

const SEARCH_ALIASES = new Map<string, keyof SearchInput>([
	["q", "query"], ["queries", "query"], ["searchquery", "query"],
	["url", "urls"], ["uri", "urls"], ["uris", "urls"],
	["reference", "ref"], ["resultid", "ref"], ["resultref", "ref"], ["refs", "ref"],
	["domain", "domains"], ["hostnames", "domains"],
]);

function example(field: keyof SearchInput): string {
	return JSON.stringify(SEARCH_EXAMPLES[field]);
}

function callExample(selector: SearchSelector, { scope, effort }: SearchInput): SearchInput {
	return {
		...SEARCH_EXAMPLES[selector],
		...(scope === undefined ? {} : { scope }),
		...(effort === undefined ? {} : { effort }),
	};
}

function retryExample(field: keyof SearchInput, params: SearchInput): string | undefined {
	// Check a hypothetical retry, never using an alias value or changing params.
	const sample: SearchInput = SEARCH_EXAMPLES[field];
	const value = field === "effort" && params.scope === "both" ? "thorough" : sample[field];
	const replacement = { [field]: value };
	const candidate = { ...params, ...replacement };
	const validated = validateKnownSearchParams(candidate, { examples: false });
	if (validated instanceof Error || !hasValidRefArgs(validated, candidate)) return;
	return JSON.stringify({ ...callExample(validated.kind, candidate), ...replacement });
}

function unknownParameter(key: string, fallback: string, params: SearchInput): string {
	const label = `Unknown parameter ${parameterName(key)}.`;
	const normalized = key.toLowerCase().replace(/[-_]/gu, "");
	const field = Object.hasOwn(SEARCH_EXAMPLES, normalized) ? normalized as keyof SearchInput : SEARCH_ALIASES.get(normalized);
	const retry = field && params[field] === undefined ? retryExample(field, params) : undefined;
	if (!retry) return `${label} ${fallback}`;
	const shape = field === "urls" || field === "domains" ? " (array of strings)" : field === "query" ? " (string or array of strings)" : "";
	return `${label} Use "${field}"${shape}: ${retry}`;
}

function parameterName(key: string): string {
	return JSON.stringify(sliceText(key, 60));
}

/** The registered unified tool. */
const SEARCH_TOOL: SearchToolName = "search";

type ValidatedSearch =
	| { kind: "query"; query: string | string[]; scope: SearchScope; effort: SearchEffort; filters?: WebFilters }
	| { kind: "urls"; urls: string[] }
	| { kind: "ref"; ref: string };

type SearchDetails = WebSearchDetails & { rawArgs?: Readonly<Record<string, unknown>> };

function hasValidRefArgs(validated: ValidatedSearch, params: SearchInput): boolean {
	return validated.kind !== "ref" || !validateRefArgs({ ref: validated.ref, find: params.find, cursor: params.cursor }).error;
}

/**
 * Local ref reads never start a provider. Validate before any retrieval begins.
 */
function validateSearchParams(params: SearchInput): ValidatedSearch | Error {
	const unknown = Object.keys(params).filter((key) => !Object.hasOwn(SearchSchema.properties, key));
	const validated = validateKnownSearchParams(params, { hasUnknown: unknown.length > 0 });
	if (!unknown.length) return validated;

	const valid = !(validated instanceof Error) && hasValidRefArgs(validated, params);
	const removal = unknown.length === 1 ? "Remove it" : "Remove them";
	const fallback = valid
		? `${removal}. Example: ${JSON.stringify(callExample(validated.kind, params))}`
		: `${removal} and fix the other arguments. Example: ${example(SEARCH_SELECTORS.find((field) => params[field] !== undefined) ?? "query")}`;
	// With multiple unknowns no single alias correction would make the call valid.
	const hint = unknown.length === 1 ? unknownParameter(unknown[0], fallback, params)
		: `Unknown parameters ${unknown.map(parameterName).join(", ")}. ${fallback}`;
	return providerError("invalid_input", validated instanceof Error ? `${validated.message}\n${hint}` : hint);
}

function validateKnownSearchParams(params: SearchInput, { examples = true, hasUnknown = false } = {}): ValidatedSearch | Error {
	const invalid: string[] = [];
	const conflicts: string[] = [];
	const add = (field: keyof SearchInput, message: string) => {
		const retry = examples ? retryExample(field, params) : undefined;
		invalid.push(message + (retry ? ` Example: ${retry}` : examples ? ` Retry with: ${example(field)}` : ""));
	};
	const { query, urls, ref, recency } = params;
	const selectors = SEARCH_SELECTORS.filter((field) => params[field] !== undefined);

	if (selectors.length !== 1) {
		const message = `Use exactly one of query, urls, or ref. Sent: ${selectors.join(", ") || "none"}.`;
		// A near-miss hint already includes a call; avoid suggesting a different mode.
		invalid.push(examples && (selectors.length || !hasUnknown) ? `${message} Example: ${example(selectors[0] ?? "query")}` : message);
	}

	if (params.scope !== undefined && !SEARCH_SCOPES.includes(params.scope)) {
		add("scope", "scope must be web, code, or both.");
	}
	if (params.effort !== undefined && !SEARCH_EFFORTS.includes(params.effort)) {
		add("effort", "effort must be fast or thorough.");
	}

	if (query !== undefined) {
		const queries = Array.isArray(query) ? query : [query];
		if (queries.length < 1 || queries.length > 3) {
			add("query", "query accepts 1 to 3 strings.");
		} else if (queries.some((part) => typeof part !== "string")) {
			add("query", "query must be a string or an array of strings.");
		} else if (queries.some((part) => !part.trim())) {
			add("query", "query must not be blank.");
		} else if (queries.some((part) => part.length > MAX_QUERY_CHARS)) {
			add("query", `query accepts at most ${MAX_QUERY_CHARS} characters per string.`);
		}
	}

	if (urls !== undefined) {
		if (!Array.isArray(urls)) add("urls", "urls must be an array of HTTP(S) URL strings.");
		else if (urls.length === 0) add("urls", "urls must contain at least one URL.");
		else if (urls.some((url) => typeof url !== "string")) add("urls", "urls must contain strings.");
		else if (urls.length > 20) add("urls", "urls accepts at most 20 URLs.");
	}

	for (const field of ["ref", "find", "cursor"] as const) {
		const value = params[field];
		if (value === undefined) continue;
		if (ref === undefined) add(field, `${field} requires ref. Remove ${field} or use a saved ref.`);
		else if (field === "ref" && typeof value === "string" && !value.trim()) {
			add(field, "ref must not be blank. Copy a saved ref.");
		} else if (typeof value !== "string" || !value.length || value.length > 200) {
			add(field, `${field} must be a string of 1 to 200 characters.`);
		}
	}

	const scope = params.scope ?? "web";
	let domains: string[] | undefined;
	if (params.domains !== undefined) {
		if (!Array.isArray(params.domains) || params.domains.length > MAX_DOMAINS) {
			add("domains", `domains must be an array of at most ${MAX_DOMAINS} hostnames.`);
		} else {
			const normalized = params.domains.map((domain) => typeof domain === "string" ? normalizeDomain(domain) : undefined);
			if (normalized.some((domain) => domain === undefined)) {
				add("domains", "domains must contain hostnames, optionally prefixed with '-'.");
			} else {
				domains = [...new Set(normalized as string[])];
			}
		}
	}
	if (recency !== undefined && !RECENCIES.includes(recency)) {
		add("recency", "recency must be day, week, month, or year.");
	}
	for (const field of ["recency", "domains"] as const) {
		if (params[field] !== undefined && (query === undefined || scope === "code")) {
			conflicts.push(`${field} requires query and web scope.`);
		}
	}

	if (query !== undefined && scope === "both" && params.effort === "fast") {
		conflicts.push('scope "both" always uses thorough effort. Remove effort, or make separate scope "web" and scope "code" calls.');
	}
	if (urls !== undefined && scope !== "web") conflicts.push("urls accept only web scope.");
	if (ref !== undefined) {
		if (params.scope !== undefined) conflicts.push("ref does not accept scope.");
		if (params.effort !== undefined) add("ref", "ref does not accept effort. Remove effort.");
	}

	if (invalid.length || conflicts.length) {
		return providerError(invalid.length ? "invalid_input" : "scope_conflict", [...invalid, ...conflicts].join(" "));
	}

	if (query !== undefined) {
		const effort = params.effort ?? (scope === "both" ? "thorough" : "fast");
		return { kind: "query", query, scope, effort, ...(recency !== undefined || domains !== undefined ? { filters: { recency, domains } } : {}) };
	}
	// URL reads have one mode; a valid effort is ignored.
	if (urls !== undefined) return { kind: "urls", urls };
	return { kind: "ref", ref: ref! };
}

/** Unified model-facing search: query, URL extraction, or local evidence read. */
export async function search(
	_toolCallId: string,
	params: SearchInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<WebSearchDetails> | undefined,
	ctx: ExtensionContext,
	options: RunSearchOptions = {},
): Promise<AgentToolResult<SearchDetails>> {
	const start = performance.now();
	const result = await run(params, signal, onUpdate, ctx, options);
	return {
		...result,
		details: {
			...result.details,
			...(isSearchArgumentError(result.details.error?.code) ? { rawArgs: params } : {}),
			durationMs: Math.round(performance.now() - start),
		},
	};
}

async function run(
	params: SearchInput,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<WebSearchDetails> | undefined,
	ctx: ExtensionContext,
	options: RunSearchOptions = {},
): Promise<AgentToolResult<WebSearchDetails>> {
	const validated = validateSearchParams(params);
	if (validated instanceof Error) {
		return formatSearchError(SEARCH_TOOL, validated);
	}

	if (validated.kind === "ref") {
		try {
			const resolved = await resolveSettings();
			// Preserve offline access if a broken config cannot express an explicit Off.
			if (!("error" in resolved) && !resolved.enabled) throw searchDisabledError();
			return searchReadRef({
				ref: validated.ref,
				...(params.find === undefined ? {} : { find: params.find }),
				...(params.cursor === undefined ? {} : { cursor: params.cursor }),
			}, ctx, signal);
		} catch (error) {
			return formatSearchError(SEARCH_TOOL, error);
		}
	}

	if (signal?.aborted) {
		return formatSearchError(SEARCH_TOOL, searchAbortError(signal.reason));
	}

	try {
		const { executeSearch } = await loadExecute();
		if (validated.kind === "urls") {
			return await executeSearch(
				{
					query: "",
					fetchOnly: true,
					urls: validated.urls,
					scope: "web",
					parallel: false,
					judge: false,
					tool: SEARCH_TOOL,
				},
				signal,
				onUpdate,
				ctx,
				options,
			);
		}

		const { query, scope, effort, filters } = validated;
		return await executeSearch(
			{
				query,
				filters,
				scope,
				parallel: effort === "thorough",
				judge: effort === "thorough",
				tool: SEARCH_TOOL,
				requireResearch: effort === "thorough",
			},
			signal,
			onUpdate,
			ctx,
			options,
		);
	} catch (error) {
		return formatSearchError(SEARCH_TOOL, error);
	}
}
