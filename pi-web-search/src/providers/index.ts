import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { braveApiKey, githubToken } from "../env.ts";
import type { OffTopicAssessment } from "../classifier/offtopic.ts";
import { type ResolvedSettings } from "./config.ts";
import { applyDomainFilter, type WebFilters } from "./filters.ts";
import { awaitWithSignal } from "./http.ts";
import { reuseTransport } from "./reuse.ts";
import { mergeStreamResults } from "./results.ts";
import { providerName } from "../ui/provider-names.ts";
import {
	DEFAULT_CHAIN,
	type ProviderError,
	type ProviderFamily,
	type ProviderKind,
	type StreamResult,
	type RetrievalEvent,
	isProviderError,
	providerError,
	providerFamily,
	searchAbortError,
} from "./types.ts";

export interface SearchRequest {
	query: string;
	/** Original user wording for providers with distinct relevance objectives. */
	objective?: string;
	filters?: WebFilters;
	/** Explicit Context7 library ID for code scope. */
	library?: string;
	/** URL retrieval without a search request. */
	fetchOnly?: boolean;
	/** Session identity enables bounded reuse for direct HTTP transports only. */
	reuseScope?: string;
	urls?: string[];
	signal?: AbortSignal;
	settings: ResolvedSettings;
	/** Optional analytics for Parallel; the session ID is hashed before sending. */
	sessionId?: string;
	modelId?: string;
	/** Pi's request-time credentials for ChatGPT-plan web search. */
	modelRegistry?: Pick<ExtensionContext["modelRegistry"], "getAll" | "getApiKeyAndHeaders" | "getProvider" | "isUsingOAuth">;
	onRetrieval?: (event: RetrievalEvent) => void;
}

/** What a transport gets; identical to SearchRequest so transports stay thin. */
export type SearchTransport = (req: SearchRequest) => Promise<StreamResult>;

export type ProviderTransportMap = Partial<Record<ProviderKind, SearchTransport>>;

export interface RunSearchOptions {
	/** Thorough transport fan-out limit for one member of a query batch. */
	transportLimit?: number;
	/** Injected transports win over the default Exa/Parallel ones. */
	transports?: ProviderTransportMap;
	/** Injected credential knowledge wins over `providerAvailability()`. */
	availability?: Partial<Record<ProviderKind, boolean>>;
	/** Overrides how the default transports are loaded. */
	loadTransports?: () => Promise<ProviderTransportMap>;
	/** Local-first URL reader override for tests. */
	readUrls?: SearchTransport;
	/** The tool scope; omitted only for cross-family research. */
	family?: ProviderFamily;
	/** Optional fast-web check, supplied by the Pi tool runner. */
	reviewRelevance?: (result: StreamResult) => Promise<OffTopicAssessment>;
}

/**
 * Capability knowledge at the registry level. Parallel is anonymous by default.
 */
export function providerAvailability(family?: ProviderFamily): Record<ProviderKind, boolean> {
	const code = family !== "web";
	return {
		exa: true,
		brave: family !== "code" && braveApiKey() !== undefined,
		openai: family !== "code",
		parallel: true,
		grep: code,
		sourcegraph: code,
		github: code && hasGitHubToken(),
		context7: code,
	};
}

/**
 * Providers that will actually run. `family` confines the set; without it
 * every available source is eligible. Config order wins, then family defaults.
 */
function listRunnableProviders(
	settings: ResolvedSettings,
	availability: Partial<Record<ProviderKind, boolean>> | undefined = undefined,
	family?: ProviderFamily,
): ProviderKind[] {
	availability ??= providerAvailability(family);
	const families = family ? [family] : ["web", "code"] as const;
	const preferred = families.flatMap((scope) => {
		const { provider, fallback } = settings[scope];
		return [provider, ...fallback, ...DEFAULT_CHAIN[scope], ...(scope === "web" ? ["brave" as const] : [])];
	});
	const chain: ProviderKind[] = [];
	for (const kind of preferred) {
		if (
			kind !== "openai" &&
			availability[kind] === true &&
			!chain.includes(kind)
		) {
			chain.push(kind);
		}
	}
	return chain;
}

/**
 * The chain is confined to one family. Config order wins when it yields a
 * usable provider in that family; otherwise the family default is used, so
 * routing to `code` still works for an operator who only ever configured `exa`.
 */
function resolveProviderChain(
	settings: ResolvedSettings,
	availability: Partial<Record<ProviderKind, boolean>> | undefined = undefined,
	family: ProviderFamily = "web",
): ProviderKind[] {
	const available = availability ?? providerAvailability(family);
	const configured = settings[family];
	const chain: ProviderKind[] = [];
	const add = (kind: ProviderKind) => {
		if (
			providerFamily(kind) === family &&
			available[kind] === true &&
			!chain.includes(kind)
		) {
			chain.push(kind);
		}
	};

	if (family === "web" && settings.openaiEnabled) {
		for (const kind of ["openai", ...DEFAULT_CHAIN.web] as const) add(kind);
		return chain;
	}
	for (const kind of [configured.provider, ...configured.fallback]) {
		if (kind !== "openai") add(kind);
	}
	if (chain.length === 0) {
		for (const kind of DEFAULT_CHAIN[family]) {
			add(kind);
		}
	}
	return chain;
}

/**
 * Walks the chain in order. Retryable errors continue to the next entry;
 * a non-retryable error or an abort propagates immediately. The last error
 * is what surfaces.
 *
 * A parent operation abort (e.g. a deadline signal composed with `withTimeout`)
 * stops the walk immediately, so a stage timeout stays retryable while an
 * operation timeout is never mistaken for a user abort.
 */
export async function runSearch(
	req: SearchRequest,
	options: RunSearchOptions = {},
): Promise<StreamResult> {
	if (isAborted(req.signal)) throw searchAbortError(req.signal?.reason);
	const chain = req.library && options.family === "code"
		? ["context7" as const]
		: resolveProviderChain(req.settings, options.availability, options.family);
	if (chain.length === 0) {
		throw missingCredentials(req.settings[options.family ?? "web"].provider, describeNoCredentials(options.family));
	}

	const transports = await searchTransports(req, options, chain);
	let lastError: ProviderError = missingCredentials(
		chain[0],
		`No transport registered for ${chain[0]}.`,
	);
	const notes: string[] = [];
	const empties: { kind: ProviderKind; result: StreamResult }[] = [];
	let lastEmpty: StreamResult | undefined;
	let firstOffTopic: { kind: ProviderKind; result: StreamResult } | undefined;

	for (let i = 0; i < chain.length; i++) {
		const kind = chain[i];
		if (isAborted(req.signal)) {
			const error = searchAbortError(req.signal?.reason);
			if (error.code === "timeout" && firstOffTopic) {
				notes.push("Search deadline reached before fallback completed.");
				break;
			}
			throw error;
		}
		const transport = transports[kind];
		if (!transport) {
			lastError = missingCredentials(
				kind,
				`No transport is registered for ${kind}.`,
			);
			continue;
		}
		req.onRetrieval?.({ type: "started", kinds: [kind] });
		try {
			const result = await retrieve(kind, req, transport);
			const more = i < chain.length - 1;
			const webSearch = providerFamily(kind) === "web" && !req.fetchOnly;
			const empty = !result.searchResults?.length && (options.family === "code" || !result.sources?.length && !result.text.trim());
			if (empty && (webSearch || more && options.family === "code")) {
				empties.push({ kind, result });
				lastEmpty = result;
				req.onRetrieval?.(outcome(kind, result, true));
				continue;
			}
			if (firstOffTopic && (result.unreadable || result.searchResults?.every((hit) => hit.type === "unparsed") && !result.sources?.length && !result.text.trim())) {
				notes.push(`${kind} returned an unreadable response.`);
				req.onRetrieval?.(outcome(kind, result));
				continue;
			}
			if (webSearch && kind !== "openai" && options.reviewRelevance && (firstOffTopic || chain.slice(i + 1).some((next) => transports[next]))) {
				const assessment = await options.reviewRelevance(result);
				if (assessment.warning) notes.push(assessment.warning);
				if (assessment.offTopic) {
					firstOffTopic ??= { kind, result };
					notes.push(`The classifier judged ${kind}'s results off-topic.`);
					continue;
				}
			}
			req.onRetrieval?.(outcome(kind, result));
			const fallbackNotes = fallbackNotices(empties, kind);
			return notes.length + fallbackNotes.length > 0 ? withNotes(result, [...notes, ...fallbackNotes]) : result;
		} catch (error) {
			if (isAborted(req.signal)) {
				const reason = searchAbortError(req.signal?.reason);
				if (reason.code === "timeout" && firstOffTopic) {
					req.onRetrieval?.(retrievalFailure(kind, reason));
					notes.push(`Search deadline reached while waiting for ${kind}.`);
					break;
				}
				throw reason;
			}
			const providerErr = toProviderError(error, kind);
			req.onRetrieval?.(retrievalFailure(kind, providerErr));
			if (providerErr.code === "aborted") throw providerErr;
			if (providerErr.retryable !== true && !firstOffTopic) throw providerErr;
			lastError = providerErr;
			notes.push(`${kind} failed (${providerErr.code}): ${providerErr.message}`);
			if (providerErr.retryable !== true) break;
		}
	}

	if (firstOffTopic) {
		const { kind, result } = firstOffTopic;
		req.onRetrieval?.(outcome(kind, result));
		return withNotes(result, [...notes, ...fallbackNotices(empties, kind),
			`Returning the first response from ${kind} after trying fallback.`]);
	}
	if (lastEmpty) {
		const emptyNotes = empties.flatMap(({ kind, result }) => [...(result.warnings ?? []), `${kind} returned no results.`]);
		return withNotes(lastEmpty, [...notes, ...emptyNotes]);
	}
	throw lastError;
}


/** An empty provider's retry advice is only useful when the whole chain comes up empty. */
function fallbackNotices(empties: { kind: ProviderKind; result: StreamResult }[], winner: ProviderKind): string[] {
	if (empties.length === 0) return [];
	const diagnostics = empties.flatMap(({ result }) => (result.warnings ?? []).filter((warning) => !isEmptyAdvice(warning)));
	const names = [...new Set(empties.map(({ kind }) => providerName[kind]))];
	const list = names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}`
		: `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
	return [...diagnostics, `${list} had no matches; results are from ${providerName[winner]}.`];
}

function isEmptyAdvice(warning: string): boolean {
	return /no matches|no results found|returned no results|returned an empty reply|shorter literal identifier|may not be indexed|language filter is unreliable|drop repo:\/language:|retry without the repo: qualifier/iu.test(warning);
}

function retrievalFailure(kind: ProviderKind, error: ProviderError): RetrievalEvent {
	return { type: "failed", kind, code: error.parallelHttpStatus === 429 ? "rate_limited" : error.code };
}

export function outcome(kind: StreamResult["providerKind"], result: StreamResult, empty = false): RetrievalEvent {
	const hasEvidence = !empty && (result.searchResults?.some((hit) => hit.type !== "unparsed") || result.sources?.length);
	return { type: result.unreadable ? "unreadable" : hasEvidence ? "contributed" : "empty", kind,
		coverage: result.coverage, unparsed: result.searchResults?.some((hit) => hit.type === "unparsed") };
}

function withNotes(result: StreamResult, notes: string[]): StreamResult {
	const extra = notes.filter((note) => !(result.warnings ?? []).includes(note));
	return extra.length === 0 ? result : {
		...result,
		warnings: [...(result.warnings ?? []), ...extra],
	};
}

/** Keep web rules out of code transports and enforce the final domain boundary locally. */
async function retrieve(kind: ProviderKind, req: SearchRequest, transport: SearchTransport): Promise<StreamResult> {
	const web = providerFamily(kind) === "web";
	const request = web ? { ...req, library: undefined } : { ...req, filters: undefined, objective: undefined };
	const result = await runTransport(kind === "openai" ? transport : (input) => reuseTransport(kind, input, transport), request);
	return web ? applyDomainFilter(result, req.filters?.domains) : result;
}

/** Loader failures skip transports, but operation cancellation must not degrade. */
async function searchTransports(req: SearchRequest, options: RunSearchOptions, kinds: readonly ProviderKind[]): Promise<ProviderTransportMap> {
	if (isAborted(req.signal)) throw searchAbortError(req.signal?.reason);
	const pending = options.transports
		? Promise.resolve(options.transports)
		: Promise.resolve().then(() => options.loadTransports?.() ?? loadDefaultTransports(kinds)).catch((error: unknown) => {
			if (isProviderError(error)) throw error;
			throw providerError("unknown", "Provider transport loader failed.", { retryable: true });
		});
	const transports = req.signal ? await awaitWithSignal(pending, req.signal) : await pending;
	if (isAborted(req.signal)) throw searchAbortError(req.signal?.reason);
	return transports;
}

/** Bound even signal-ignoring transports and stop their late progress updates. */
async function runTransport(transport: SearchTransport, req: SearchRequest): Promise<StreamResult> {
	const pending = Promise.resolve().then(() => {
		if (isAborted(req.signal)) throw searchAbortError(req.signal?.reason);
		return transport(req);
	});
	const result = req.signal ? await awaitWithSignal(pending, req.signal) : await pending;
	if (isAborted(req.signal)) throw searchAbortError(req.signal?.reason);
	return result;
}

function missingCredentials(kind: ProviderKind, message: string): ProviderError {
	return providerError("missing_credentials", `${kind}: ${message}`);
}

function isAborted(signal: AbortSignal | undefined): boolean {
	return signal !== undefined && signal.aborted;
}

function toProviderError(error: unknown, kind?: ProviderKind): ProviderError {
	if (isProviderError(error) && (kind !== "openai" || error.retryable === true || error.code === "aborted")) return error;
	// A failure outside the ChatGPT adapter (e.g. in result normalization)
	// must also allow fallback, without surfacing an upstream diagnostic.
	if (kind === "openai") {
		if (error instanceof Error && error.name === "AbortError") return searchAbortError(undefined);
		return providerError("tool_error", "ChatGPT search did not complete.", { retryable: true });
	}
	const message = error instanceof Error ? error.message : String(error);
	return providerError("unknown", message);
}

/**
 * Trimmed: the transports trim before use, so an untrimmed check would treat a
 * whitespace-only key as present and then fail non-retryably, which suppresses
 * the fallback it was supposed to enable.
 */
export function hasGitHubToken(): boolean {
	return githubToken() !== undefined;
}

/**
 * Runs at most two available transports per family concurrently, in configured
 * preference order. Mixed retrieval reserves capacity for both web and code.
 *
 * Edge cases:
 * - missing credentials skip that source with a warning
 * - a missing transport skips that source with a warning
 * - one provider failing does not fail the search
 * - empty hits are kept as a warning, not an error
 * - user abort cancels the whole fan-out and is never treated as partial success
 * - if every provider fails, the last error surfaces
 */
export async function runParallelSearch(
	req: SearchRequest,
	options: RunSearchOptions = {},
): Promise<StreamResult> {
	if (isAborted(req.signal)) {
		throw searchAbortError(req.signal?.reason);
	}

	const availability = options.availability ?? providerAvailability(options.family);
	const requested =
		options.family === undefined
			? [...DEFAULT_CHAIN.web, ...DEFAULT_CHAIN.code]
			: DEFAULT_CHAIN[options.family];
	const kinds = req.library && options.family === "code"
		? ["context7" as const]
		: listRunnableProviders(req.settings, availability, options.family).filter((kind) =>
			!req.library || providerFamily(kind) === "web").concat(req.library ? ["context7"] : []);
	const skipNotes = requested
		.filter((kind) => availability[kind] !== true)
		.map((kind) => `${kind} skipped: not available.`);
	if (kinds.length === 0) {
		throw missingCredentials(req.settings[options.family ?? "web"].provider, describeNoCredentials(options.family));
	}

	const transports = await searchTransports(req, options, kinds);

	const warnings: string[] = [...skipNotes];
	const eligible: ProviderKind[] = [];
	const counts = { web: 0, code: 0 };
	for (const kind of kinds) {
		if (!transports[kind]) {
			warnings.push(`No transport is registered for ${kind}.`);
			continue;
		}
		const family = providerFamily(kind);
		if (counts[family] >= 2) continue;
		counts[family]++;
		eligible.push(kind);
	}
	const limit = options.transportLimit ?? eligible.length;
	const codeSlot = options.family === undefined && limit >= 2 && !eligible.slice(0, limit).some((kind) => providerFamily(kind) === "code")
		? eligible.find((kind) => providerFamily(kind) === "code")
		: undefined;
	const runnable = codeSlot ? [...eligible.slice(0, limit - 1), codeSlot] : eligible.slice(0, limit);
	if (runnable.length === 0) {
		throw missingCredentials(
			kinds[0],
			`No transport registered for ${kinds.join(", ")}.`,
		);
	}

	req.onRetrieval?.({ type: "started", kinds: runnable });
	const settled = await Promise.allSettled(
		runnable.map(async (kind) => {
			const transport = transports[kind];
			if (!transport) {
				throw missingCredentials(kind, `No transport is registered for ${kind}.`);
			}
			return { kind, result: await retrieve(kind, req, transport) };
		}),
	);

	if (isAborted(req.signal)) {
		throw searchAbortError(req.signal?.reason);
	}

	const successes: { kind: ProviderKind; result: StreamResult }[] = [];
	let lastError: ProviderError | undefined;
	for (let i = 0; i < settled.length; i++) {
		const kind = runnable[i];
		const item = settled[i];
		if (item.status === "fulfilled") {
			const { result } = item.value;
			const hits = result.searchResults?.length ?? 0;
			if (hits === 0) {
				warnings.push(`${kind} returned no results.`);
			}
			req.onRetrieval?.(outcome(kind, result));
			successes.push(item.value);
			continue;
		}
		const err = toProviderError(item.reason);
		req.onRetrieval?.(retrievalFailure(kind, err));
		if (err.code === "aborted") {
			throw err;
		}
		lastError = err;
		warnings.push(`${kind} failed (${err.code}): ${err.message}`);
	}

	if (successes.length === 0) {
		throw lastError ??
			missingCredentials(runnable[0], "Every parallel provider failed.");
	}

	return mergeStreamResults(successes, warnings);
}

/** Names the credential that would actually unlock the family in question. */
export const NO_WEB_PROVIDER_MESSAGE = "No web provider is available. Run /web-search to turn on Exa or Parallel.";

function describeNoCredentials(target: ProviderFamily = "web"): string {
	return target === "web" ? NO_WEB_PROVIDER_MESSAGE
		: "No code provider has credentials. Set GITHUB_TOKEN or run gh auth login for GitHub; grep.app and Sourcegraph need no key.";
}

const transportLoaders: Record<ProviderKind, [load: () => Promise<unknown>, exportName: string]> = {
	exa: [() => import("./exa.ts"), "exaSearch"],
	parallel: [() => import("./parallel.ts"), "parallelSearch"],
	grep: [() => import("./grep.ts"), "grepSearch"],
	sourcegraph: [() => import("./sourcegraph.ts"), "sourcegraphSearch"],
	github: [() => import("./github.ts"), "githubSearch"],
	brave: [() => import("./brave.ts"), "braveSearch"],
	openai: [() => import("./openai.ts"), "openaiSearch"],
	context7: [() => import("./context7.ts"), "context7Search"],
};
/** Holds promises, not results: concurrent first searches must share one import (see lazy.ts). */
const loadedTransports = new Map<ProviderKind, Promise<SearchTransport | ProviderError>>();

function loadTransport(kind: ProviderKind): Promise<SearchTransport | ProviderError> {
	const loaded = loadedTransports.get(kind) ?? importTransport(kind);
	loadedTransports.set(kind, loaded);
	return loaded;
}

async function importTransport(kind: ProviderKind): Promise<SearchTransport | ProviderError> {
	try {
		const [load, exportName] = transportLoaders[kind];
		const module = await load() as Record<string, unknown>;
		const fn = module[exportName];
		if (typeof fn !== "function") throw new Error(`Missing ${exportName}`);
		return fn as SearchTransport;
	} catch {
		return providerError("unknown", `The ${kind} provider failed to load.`, { retryable: true });
	}
}

/** Load only the requested provider modules and reuse them across calls. */
async function loadDefaultTransports(kinds: readonly ProviderKind[]): Promise<ProviderTransportMap> {
	const map: ProviderTransportMap = {};
	await Promise.all(kinds.map(async (kind) => {
		const loaded = await loadTransport(kind);
		map[kind] = typeof loaded === "function" ? loaded : async () => { throw loaded; };
	}));
	return map;
}
