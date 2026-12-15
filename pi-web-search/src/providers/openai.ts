import { normalizeContext, type OpenAICodexResponsesOptions } from "@earendil-works/pi-ai";
import { domainPolicy } from "./filters.ts";
import type { SearchRequest } from "./index.ts";
import { publicResultUrl } from "./result-url.ts";
import { sourcesFromResults } from "./results.ts";
import { asRecord, isProviderError, providerError, searchAbortError, type ProviderError, type SearchResultDetail, type StreamResult } from "./types.ts";

const CHATGPT_MODEL = "gpt-6.2-sol";
const USAGE_LIMIT = /usage[_ ]limit|usage_not_included|rate[_ ]limit|insufficient_quota|too many requests/iu;
const routes = [
	{ provider: "openai-codex", api: "openai-codex-responses", base: "https://chatgpt.com/backend-api", path: "/codex/responses" },
	{ provider: "openai", api: "openai-responses", base: "https://api.openai.com/v1", path: "/responses" },
];

const missingLogin = () => providerError("missing_credentials", "ChatGPT search needs a Pi OAuth login.", { retryable: true });
const failedSearch = () => providerError("tool_error", "ChatGPT search did not complete.", { retryable: true });
const abortedSearch = () => searchAbortError(undefined, "ChatGPT search was aborted.");

export async function openaiSearch(req: SearchRequest): Promise<StreamResult> {
	if (req.signal?.aborted) throw searchAbortError(req.signal.reason);
	const outcome = await searchChatGPT(req).catch((error: unknown) => {
		if (req.signal?.aborted) return searchAbortError(req.signal.reason);
		if ((error instanceof Error && error.name === "AbortError") || (isProviderError(error) && error.code === "aborted")) return abortedSearch();
		// Registry and SDK exceptions can contain credentials or provider diagnostics.
		return failedSearch();
	});
	if (outcome instanceof Error) throw outcome;
	return outcome;
}

async function searchChatGPT(req: SearchRequest): Promise<StreamResult | ProviderError> {
	const registry = req.modelRegistry;
	if (!registry) return missingLogin();
	const models = registry.getAll();
	for (const route of routes) {
		const candidates = models.filter((model) => model.provider === route.provider && model.api === route.api && registry.isUsingOAuth(model));
		const activeCodexModel = models.some((model) => model.provider === "openai-codex" && model.id === req.modelId);
		const model = (activeCodexModel ? candidates.find((model) => model.id === req.modelId) : undefined)
			?? candidates.find((model) => model.id === CHATGPT_MODEL) ?? (route.provider === "openai-codex" ? candidates[0] : undefined);
		if (!model) continue;
		const provider = registry.getProvider(route.provider);
		if (!provider) continue;
		const auth = await registry.getApiKeyAndHeaders(model);
		if (req.signal?.aborted) return searchAbortError(req.signal.reason);
		if (!auth.ok || !auth.apiKey || auth.apiKey.startsWith("sk-")) continue;
		// Never forward subscription credentials to a model or auth URL override.
		if ((auth.baseUrl ?? model.baseUrl).replace(/\/+$/u, "") !== route.base) continue;

		const { includes, excludes } = domainPolicy(req.filters?.domains);
		const filters = {
			...(includes.length ? { allowed_domains: includes } : {}),
			...(excludes.length ? { blocked_domains: excludes } : {}),
		};
		const tool = { type: "web_search", ...(includes.length || excludes.length ? { filters } : {}) };
		const context = normalizeContext({
			systemPrompt: "Use web search and give a short answer with citations." +
				(req.filters?.recency ? ` Prefer results published in the past ${req.filters.recency}.` : ""),
			messages: [{ role: "user", content: req.objective ?? req.query, timestamp: Date.now() }],
		});
		const cited = new Map<string, SearchResultDetail>();
		const searched = new Map<string, SearchResultDetail>();
		let status: number | undefined;
		let usageLimited = false;
		const options: OpenAICodexResponsesOptions = {
			apiKey: auth.apiKey, headers: auth.headers, env: auth.env, signal: req.signal,
			timeoutMs: req.settings.timeoutMs, maxRetries: 0, cacheRetention: "none", transport: "sse",
			onPayload: (payload) => ({ ...asRecord(payload), tools: [tool], include: ["web_search_call.action.sources"] }),
			onResponse: (response) => { status = response.status; },
			fetch: (input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
				if (url !== route.base + route.path || headers.get("authorization") !== `Bearer ${auth.apiKey}`) {
					throw new Error("Unexpected ChatGPT search endpoint or authorization.");
				}
				return fetch(input, { ...init, redirect: "error" });
			},
			onProviderStreamEvent: (raw) => {
				const event = asRecord(raw);
				const response = asRecord(event?.response);
				if (event?.type === "error" || event?.type === "response.failed") {
					const error = asRecord(response?.error) ?? event;
					usageLimited ||= USAGE_LIMIT.test(`${error.code ?? ""} ${error.message ?? ""}`);
				}
				if (event?.type === "response.output_item.done") collectItem(event.item, cited, searched);
				if (event?.type === "response.completed" && Array.isArray(response?.output)) {
					for (const item of response.output) collectItem(item, cited, searched);
				}
			},
		};
		const result = await provider.stream({ ...model, baseUrl: route.base }, context, options).result();
		if (req.signal?.aborted) return searchAbortError(req.signal.reason);
		if (result.stopReason === "aborted") return abortedSearch();
		if (usageLimited || status === 429 || USAGE_LIMIT.test(result.errorMessage ?? "")) {
			return providerError("rate_limited", "ChatGPT search reached its plan usage limit.", { status: 429 });
		}
		if (status === 401 || status === 403) return missingLogin();
		if (status !== undefined && status >= 400) return providerError("http_error", `ChatGPT search failed with status ${status}.`, { status });
		if (result.stopReason === "error") return failedSearch();
		const searchResults = [...cited.values(), ...[...searched].flatMap(([url, hit]) => cited.has(url) ? [] : [hit])];
		return {
			providerKind: "openai", searchResults, sources: sourcesFromResults(searchResults),
			text: cited.size ? result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") : "",
		};
	}
	return missingLogin();
}

function collectItem(value: unknown, cited: Map<string, SearchResultDetail>, searched: Map<string, SearchResultDetail>) {
	const item = asRecord(value);
	if (item?.type === "web_search_call") {
		const sources = asRecord(item.action)?.sources;
		if (Array.isArray(sources)) for (const source of sources) addHit(asRecord(source), searched);
	} else if (item?.type === "message" && Array.isArray(item.content)) {
		for (const part of item.content) {
			const annotations = asRecord(part)?.annotations;
			if (!Array.isArray(annotations)) continue;
			for (const value of annotations) {
				const annotation = asRecord(value);
				if (annotation?.type === "url_citation") addHit(annotation, cited);
			}
		}
	}
}

function addHit(item: Record<string, unknown> | undefined, hits: Map<string, SearchResultDetail>) {
	const url = publicResultUrl(item?.url);
	if (!url || hits.has(url)) return;
	const title = typeof item?.title === "string" ? item.title : undefined;
	hits.set(url, { url, title, source: "openai" });
}
