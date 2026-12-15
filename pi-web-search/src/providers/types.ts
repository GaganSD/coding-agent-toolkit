export type ProviderKind = "exa" | "parallel" | "grep" | "sourcegraph" | "github" | "brave" | "context7" | "openai";
/** Jina extracts known pages; it never participates in search routing. */
export type EvidenceProvider = ProviderKind | "jina" | "local";

/**
 * Sources answer different questions. Exa/Parallel answer web questions;
 * grep.app/Sourcegraph/GitHub answer code questions. The fallback chain never crosses a
 * boundary, because falling back from a web source to a code source answers a
 * different question than the caller asked.
 */
export type ProviderFamily = "web" | "code";

export const PROVIDER_FAMILY: Record<ProviderKind, ProviderFamily> = {
	exa: "web",
	parallel: "web",
	grep: "code",
	sourcegraph: "code",
	github: "code",
	brave: "web",
	context7: "code",
	openai: "web",
};

export const PROVIDER_KINDS: readonly ProviderKind[] = [
	"exa",
	"parallel",
	"grep",
	"sourcegraph",
	"github",
	"brave",
	"context7",
	"openai",
];

const SOURCE_FAMILIES = new Map<string, ProviderFamily>([...Object.entries(PROVIDER_FAMILY), ["jina", "web"], ["local", "web"]]);

/** Provider provenance can contain comma-separated contributors after deduplication. */
export function isCodeSource(source?: string): boolean {
	return (source ?? "").split(", ").some((tag) => SOURCE_FAMILIES.get(tag) === "code");
}

export function sourceFamily(source?: string): ProviderFamily | undefined {
	const families = new Set((source ?? "").split(", ").map((tag) => SOURCE_FAMILIES.get(tag)).filter((family) => family !== undefined));
	return families.size === 1 ? families.values().next().value : undefined;
}

/** Default order tried within a family when config does not override it. */
export const DEFAULT_CHAIN: Record<ProviderFamily, ProviderKind[]> = {
	web: ["exa", "parallel"],
	code: ["grep", "sourcegraph", "github"],
};

export function providerFamily(kind: ProviderKind): ProviderFamily {
	return PROVIDER_FAMILY[kind];
}


export interface Source {
	title: string;
	url: string;
}

export interface SearchResultDetail {
	title?: string;
	url?: string;
	query?: string;
	source?: string;
	pageAge?: string | null;
	citedText?: string;
	/** Provider-supplied candidate and selected query excerpt, internal only. */
	highlight?: string;
	previewText?: string;
	/** Zero-based query association for a batched tool call. */
	queryGroup?: number;
	status?: string;
	type?: string;
	/** Link-only hit that must not be stored or assigned a passage ref. */
	noRef?: true;
	/** Stable one-based hit handle, assigned in stored order before preview selection. */
	ref?: string;
}

export interface QueryGroup {
	query: string;
	duplicates?: number;
	failed?: boolean;
	providers?: EvidenceProvider[];
	text?: string;
	sources?: Source[];
}

export interface StreamResult {
	queryGroups?: QueryGroup[];
	/** Markdown summary; "" when the provider only returns documents. */
	text: string;
	sources?: Source[];
	providerKind: EvidenceProvider;
	/** UI-only coverage signals: no raw private or unverifiable result data. */
	coverage?: SearchCoverage;
	/** Provider response could not be interpreted; not a confirmed absence of matches. */
	unreadable?: boolean;
	/** Renderer-only marker for evidence returned from the session cache. */
	cached?: boolean;
	/** Every provider that contributed, when more than one ran. */
	providers?: EvidenceProvider[];
	searchResults?: SearchResultDetail[];
	/** Exa requestId or Parallel search_id. Joined when several ran. */
	requestId?: string;
	usage?: { name: string; count: number }[];
	warnings?: string[];
	scope?: "web" | "code" | "both";
	classifierStatus?: "ran" | "disabled" | "unavailable" | "skipped";
	/** Decision-layer audit trail; absent whenever classifier did not run. */
	classifier?: {
		sufficient: boolean;
		lowConfidence: boolean;
		/** Count withheld as unsafe. */
		suppressed: number;
		/** URLs withheld, so a suppression is never invisible. */
		suppressedUrls: string[];
	};
}

const CODES = [
	"invalid_input",
	"scope_conflict",
	"blocked_private_network",
	"missing_credentials",
	"invalid_config",
	"search_disabled",
	"http_error",
	"rate_limited",
	"network_error",
	"timeout",
	"aborted",
	"parse_error",
	"rpc_error",
	"tool_error",
	"unknown",
] as const;

export type ProviderErrorCode = (typeof CODES)[number];

export interface SearchCoverage { withheld?: boolean; incomplete?: boolean }

export type RetrievalEvent = { type: "started"; kinds: EvidenceProvider[] }
	| { type: "failed"; kind: EvidenceProvider; code: ProviderErrorCode }
	| { type: "empty" | "contributed" | "unreadable"; kind: EvidenceProvider; coverage?: SearchCoverage; unparsed?: boolean };

/** Thrown by transports; `code` is stable and used for fallback + error details. */
export interface ProviderError extends Error {
	code: ProviderErrorCode;
	status?: number;
	/** HTTP status hidden by a legacy transport wrapper; renderer only. */
	parallelHttpStatus?: number;
	/** JSON-RPC error code, kept separate from `status` (which is HTTP). */
	rpcCode?: number;
	retryable?: boolean;
	/** Trusted HTTP Retry-After delay, bounded by the retrieval reuse policy. */
	retryAfterMs?: number;
}

export interface ProviderErrorOptions {
	status?: number;
	rpcCode?: number;
	retryable?: boolean;
	cause?: unknown;
	retryAfterMs?: number;
}

const RETRYABLE_CODES = new Set<ProviderErrorCode>([
	"http_error",
	"rate_limited",
	"network_error",
	"timeout",
]);

/** 4xx client errors are not worth another provider; 5xx usually is. */
function isRetryable(code: ProviderErrorCode, status?: number): boolean {
	if (code === "http_error") {
		return status === undefined || status >= 500;
	}
	return RETRYABLE_CODES.has(code);
}

export function providerError(
	code: ProviderErrorCode,
	message: string,
	opts: ProviderErrorOptions = {},
): ProviderError {
	const error = new Error(message) as ProviderError;
	error.name = "ProviderError";
	error.code = code;
	if (opts.status !== undefined) {
		error.status = opts.status;
	}
	if (opts.rpcCode !== undefined) {
		error.rpcCode = opts.rpcCode;
	}
	if (opts.retryAfterMs !== undefined) error.retryAfterMs = opts.retryAfterMs;
	error.retryable = opts.retryable ?? isRetryable(code, opts.status);
	if (opts.cause !== undefined) {
		error.cause = opts.cause;
	}
	return error;
}

export function isProviderError(value: unknown): value is ProviderError {
	if (!(value instanceof Error)) {
		return false;
	}
	const code = (value as { code?: unknown }).code;
	return typeof code === "string" && PROVIDER_ERROR_CODES.has(code);
}

const PROVIDER_ERROR_CODES = new Set<string>(CODES);

/** Preserve typed reasons (including operation timeouts), normalizing only bare aborts. */
export function searchAbortError(reason: unknown, message = "search was aborted."): ProviderError {
	return isProviderError(reason) ? reason : providerError("aborted", message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}
