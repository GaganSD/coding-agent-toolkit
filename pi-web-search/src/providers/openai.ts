import { normalizeContext, type OpenAICodexResponsesOptions } from "@earendil-works/pi-ai";
import { domainPolicy } from "./filters.ts";
import type { SearchRequest } from "./index.ts";
import { publicResultUrl } from "./result-url.ts";
import { sourcesFromResults } from "./results.ts";
import { asRecord, isProviderError, providerError, searchAbortError, type ProviderError, type SearchResultDetail, type StreamResult } from "./types.ts";

const CHATGPT_MODEL = "gpt-6.2-sol";
const USAGE_LIMIT = /usage[_ ]limit|usage_not_included|rate[_ ]limit|insufficient_quota|too many requests/iu;
const LINK_OR_URL = /\[[^\]]*\]|\]\s*(?:\(|\[|:)|\b(?:[a-z][a-z\d+.-]*:\S|www\.)/iu;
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
	const priority = (id: string) => id === req.modelId ? 0 : id === CHATGPT_MODEL ? 1 : 2;
	const choices = routes.flatMap((route) => {
		const [model] = models.filter((model) => model.provider === route.provider && model.api === route.api && registry.isUsingOAuth(model))
			.sort((a, b) => priority(a.id) - priority(b.id));
		return model ? [{ route, model }] : [];
	});
	for (const { route, model } of choices.sort((a, b) => priority(a.model.id) - priority(b.model.id))) {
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
		const searched = new Map<string, SearchResultDetail>();
		const messages = new Map<unknown, { text: string; annotations: unknown[] }[]>();
		const collectItem = (raw: unknown, index: unknown) => {
			const item = asRecord(raw);
			if (item?.type === "web_search_call") {
				const sources = asRecord(item.action)?.sources;
				if (!Array.isArray(sources)) return;
				for (const source of sources) {
					const hit = readHit(asRecord(source));
					if (hit?.url && !searched.has(hit.url)) searched.set(hit.url, { ...hit, noRef: true });
				}
			} else if (item?.type === "message" && Array.isArray(item.content)) {
				const key = item.id ?? index ?? item;
				const previous = messages.get(key);
				const parts = item.content.flatMap((block) => {
					const part = asRecord(block);
					return part?.type === "output_text" && typeof part.text === "string"
						? [{ text: part.text, annotations: Array.isArray(part.annotations) ? part.annotations : [] }] : [];
				});
				// The item and terminal events can carry different annotations for the same text.
				messages.set(key, parts.map((part, i) => previous?.[i]?.text === part.text
					? { ...part, annotations: [...previous[i].annotations, ...part.annotations] } : part));
			}
		};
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
				if (event?.type === "response.output_item.done") collectItem(event.item, event.output_index);
				if ((event?.type === "response.completed" || event?.type === "response.done" || event?.type === "response.incomplete") && Array.isArray(response?.output)) {
					response.output.forEach(collectItem);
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
		if (status !== undefined && status >= 400) return providerError("http_error", `ChatGPT search failed with status ${status}.`, { status, retryable: true });
		if (result.stopReason !== "stop" && result.stopReason !== "length") return failedSearch();
		const cited = new Map<string, CitedHit>();
		const answers = new Set<string>();
		for (const parts of messages.values()) {
			for (const { text, annotations } of parts) collectCitations(text, annotations, cited);
			answers.add(parts.map((part) => part.text).join(""));
		}
		const searchResults: SearchResultDetail[] = [
			...[...cited.values()].map(({ hit, passages }): SearchResultDetail => passages.size
				? { ...hit, citedText: [...passages].join("\n\n") } : { ...hit, noRef: true }),
			...[...searched].flatMap(([url, hit]) => cited.has(url) ? [] : [hit]),
		];
		const text = result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
		return {
			providerKind: "openai", searchResults, sources: sourcesFromResults(searchResults),
			text: cited.size ? text || [...answers].join("\n\n") : "",
			...(req.filters?.recency ? { warnings: [`ChatGPT search cannot apply recency "${req.filters.recency}".`] } : {}),
		};
	}
	return missingLogin();
}

function readHit(item: Record<string, unknown> | undefined): (SearchResultDetail & { url: string }) | undefined {
	const url = publicResultUrl(item?.url);
	if (!url) return;
	return { url, title: typeof item?.title === "string" ? item.title : undefined, source: "openai" };
}

interface Span { start: number; end: number }
interface CitedHit { hit: SearchResultDetail; passages: Set<string> }

function collectCitations(text: string, annotations: unknown[], cited: Map<string, CitedHit>) {
	const splitsPair = (index: number) => /[\uDC00-\uDFFF]/u.test(text[index] ?? "");
	const spans: (Span & { url?: string })[] = [];
	let invalidOffsets = false;
	for (const raw of annotations) {
		const annotation = asRecord(raw);
		const hit = annotation?.type === "url_citation" ? readHit(annotation) : undefined;
		if (hit) {
			const citation = cited.get(hit.url) ?? { hit, passages: new Set<string>() };
			citation.hit.title ??= hit.title;
			cited.set(hit.url, citation);
		}
		const { start_index: start, end_index: end } = annotation ?? {};
		if (typeof start !== "number" || typeof end !== "number" || !Number.isInteger(start) || !Number.isInteger(end)
			|| start < 0 || start >= end || end > text.length || splitsPair(start) || splitsPair(end)) {
			invalidOffsets = true;
			continue;
		}
		spans.push({ ...markerBounds(text, start, end), url: hit?.url });
	}
	if (invalidOffsets) return; // A missing marker makes every passage in this block ambiguous.

	const markers: typeof spans = [];
	for (const span of spans.sort((a, b) => a.start - b.start)) {
		const last = markers.at(-1);
		if (last && span.start < last.end) {
			last.end = Math.max(last.end, span.end);
			if (last.url !== span.url) last.url = undefined; // Ambiguous attribution; keep only the boundary.
		} else markers.push(span);
	}

	let previousEnd = 0;
	for (const { start, end, url } of markers) {
		const passage = text.slice(previousEnd, start).split(/\r?\n[ \t]*\r?\n|\u2029/u).at(-1)?.trim();
		previousEnd = end;
		if (url && passage && !LINK_OR_URL.test(passage)) cited.get(url)?.passages.add(passage);
	}
}

function markerBounds(text: string, start: number, end: number): Span {
	// Include balanced wrappers and their interior whitespace, not the prose outside.
	while (true) {
		let left = start, right = end;
		while (/\s/u.test(text[left - 1] ?? "")) left--;
		while (/\s/u.test(text[right] ?? "")) right++;
		if (text[left - 1] !== "(" || text[right] !== ")") return { start, end };
		start = left - 1;
		end = right + 1;
	}
}
