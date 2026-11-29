import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import net from "node:net";
import dgram from "node:dgram";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvidenceProvider } from "../../../src/providers/types.ts";

export const directory = fileURLToPath(new URL(".", import.meta.url));
export const routes = {
	exa: "https://mcp.exa.ai/mcp",
	"exa-rest": "https://api.exa.ai/search",
	parallel: "https://search.parallel.ai/mcp",
	grep: "https://mcp.grep.app/",
	sourcegraph: "https://sourcegraph.com/.api/search/stream",
	github: "https://api.github.com/search/code",
	brave: "https://api.search.brave.com/res/v1/web/search",
	"brave-context": "https://api.search.brave.com/res/v1/llm/context",
	context7: "https://context7.com/api/v3/search",
} satisfies Partial<Record<EvidenceProvider | "exa-rest" | "brave-context", string>>;

export type Transport = keyof typeof routes;
export interface Evidence { title: string; url: string; text: string }
export interface Fault { id: string; status?: number; retryable: boolean; mcpOnly?: boolean }
type Request = { jsonrpc?: string; method?: string; id?: number; params?: { name?: string; arguments?: Record<string, unknown> }; query?: string };
export interface Fixture {
	transport: Transport;
	evidence: Evidence[];
	query: string;
	fault?: Fault;
	onRequest?: (url: URL, init: RequestInit | undefined) => void;
}

function loadJson<T>(path: string): T {
	return JSON.parse(readFileSync(join(directory, path), "utf8")) as T;
}

export const excerpts: Record<string, string> = {
	fact: "The package checks exact evidence spans and preserves their URLs. This test passage is long enough to exercise pagination. ".repeat(100),
	code: "export function example(input: string) { return input.trim(); }",
};
export const faults = loadJson<Fault[]>("faults.json");

export function evidenceFor(id: string, step: number, category: string, transport: Transport): Evidence[] {
	const body = excerpts[category];
	assert.ok(body, `Unknown evidence category: ${category}`);
	const counts = category === "fact" ? 3 : 2;
	return Array.from({ length: counts }, (_, index) => {
		const path = `${id}-${step + 1}-${index + 1}.ts`;
		const url = transport === "grep" || transport === "sourcegraph" || transport === "github"
			? `https://github.com/public-example/replay/blob/main/${path}`
			: `https://example.org/${id}/${step + 1}/${index + 1}`;
		return { title: `Fixture ${id}, source ${index + 1}`, url, text: body };
	});
}

const mcpTools = { exa: "web_search_exa", parallel: "web_search", grep: "searchGitHub" } as const;
function isMcp(transport: Transport): transport is keyof typeof mcpTools {
	return Object.hasOwn(mcpTools, transport);
}

function json(body: unknown, status = 200, headers?: HeadersInit): Response {
	return Response.json(body, { status, headers });
}

function literalCodeQuery(query: string | undefined): string | undefined {
	return query?.split(/\s+/u).filter((word) => !/^(repo|language):/iu.test(word)).join(" ");
}

function match(fixture: Fixture, url: URL, method: string, rpc: Request): boolean {
	const { transport, query } = fixture;
	const endpoint = new URL(routes[transport]);
	if (url.origin !== endpoint.origin) return false;
	if (transport === "context7") {
		return url.pathname === endpoint.pathname && method === "GET"
			&& url.searchParams.get("type") === "json" && url.searchParams.get("query") === query;
	}
	if (url.pathname !== endpoint.pathname) return false;

	if (isMcp(transport)) {
		if (url.search !== endpoint.search) return false;
		if (method === "DELETE") return true;
		if (method !== "POST" || rpc.jsonrpc !== "2.0") return false;
		if (rpc.method === "initialize" || rpc.method === "notifications/initialized") return true;
		if (rpc.method !== "tools/call" || rpc.params?.name !== mcpTools[transport]) return false;
		const args = rpc.params.arguments;
		if (transport === "parallel") return args?.objective === query;
		if (transport === "grep") return args?.query === literalCodeQuery(query);
		return args?.query === query;
	}

	if (transport === "exa-rest") return method === "POST" && rpc.query === query;
	if (transport === "sourcegraph") {
		const literal = literalCodeQuery(query);
		return method === "GET" && literal !== undefined && url.searchParams.get("q")?.startsWith(literal + " ") === true;
	}
	return method === "GET" && url.searchParams.get("q") === query;
}

function fixtureResponse(fixture: Fixture, rpc: Request, method: string, session: number): Response {
	const { transport, evidence } = fixture;
	if (isMcp(transport)) {
		if (method === "DELETE" || rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
		if (rpc.method === "initialize") {
			return json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }, 200,
				{ "Mcp-Session-Id": `replay-${session}` });
		}
		const result = transport === "parallel"
			? { content: [], structuredContent: { results: evidence.map(({ title, url, text }) => ({ title, url, excerpts: [text] })) } }
			: { content: [{ type: "text", text: mcpEvidence(transport, evidence) }] };
		return json({ jsonrpc: "2.0", id: rpc.id, result });
	}
	if (transport === "exa-rest") return json(exaEvidence(evidence));
	if (transport === "brave") return json({ web: { results: evidence.map(({ title, url, text }) => ({ title, url, description: text })) } });
	if (transport === "brave-context") return json({
		grounding: { generic: evidence.map(({ title, url, text }) => ({ title, url, snippets: [text] })), map: [] },
		sources: Object.fromEntries(evidence.map(({ title, url }) => [url, { title, hostname: new URL(url).hostname, age: [] }])),
	});
	if (transport === "context7") {
		return json({ codeSnippets: [],
			infoSnippets: evidence.map(({ title, url, text }) => ({
				libraryId: "/public-example/library", breadcrumb: title, pageId: url, content: text,
			})) });
	}
	if (transport === "github") return json({ items: evidence.map(({ url, text }) => ({
		html_url: url, path: url.split("/").at(-1), repository: { full_name: "public-example/replay", private: false },
		text_matches: [{ fragment: text }],
	})) });
	const matches = evidence.map(({ url, text }) => ({
		repository: "github.com/public-example/replay", commit: "main", path: url.split("/").at(-1),
		lineMatches: [{ line: text }],
	}));
	return new Response(`event: matches\ndata: ${JSON.stringify(matches)}\n\nevent: progress\ndata: {"done":true}\n\n`);
}

function exaEvidence(evidence: Evidence[]) {
	return { results: evidence.map(({ title, url, text }) => ({ title, url, highlights: [text] })) };
}

function mcpEvidence(transport: "exa" | "grep", evidence: Evidence[]): string {
	if (transport === "exa") {
		return evidence.map(({ title, url, text }) => `Title: ${title}\nURL: ${url}\nHighlights:\n${text}`).join("\n\n");
	}
	return evidence.map(({ url, text }) => `Repository: public-example/replay\nPath: ${url.split("/").at(-1)}\nURL: ${url}\n--- Snippet 1 (Line 1) ---\n${text}`).join("\n");
}

function faultResponse(fault: Fault, signal?: AbortSignal | null): Response {
	if (fault.status !== undefined) return new Response("Synthetic upstream failure.", {
		status: fault.status,
	});
	if (fault.id === "mcp-disconnect") throw new TypeError("Synthetic transport disconnect.");
	if (fault.id === "malformed-json") return new Response('{"unclosed":', { headers: { "Content-Type": "application/json" } });
	return new Response(new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"incomplete":'));
			if (signal?.aborted) controller.close();
		},
	}), { headers: { "Content-Type": "application/json" } });
}

export class Replay {
	attempts: { host: string; path: string; method: string; rpc?: string }[] = [];
	private misses: string[] = [];
	private fixtures: Fixture[] = [];
	private session = 0;

	use(fixtures: Fixture[]): void {
		this.assertClean();
		this.fixtures = fixtures;
		this.attempts = [];
	}

	async fetch(input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> {
		const url = new URL(input instanceof Request ? input.url : input);
		const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
		const body = init?.body ?? (input instanceof Request ? await input.text() : undefined);
		let rpc: Request = {};
		try {
			if (typeof body === "string" && body.length) rpc = JSON.parse(body);
		} catch {
			this.miss(method, url);
		}
		this.attempts.push({ host: url.host, path: url.pathname, method, ...(rpc.method ? { rpc: rpc.method } : {}) });
		const fixture = this.fixtures.find((candidate) => match(candidate, url, method, rpc));
		if (!fixture) this.miss(method, url);
		const isCall = !isMcp(fixture.transport) || rpc.method === "tools/call";
		if (isCall) {
			fixture.onRequest?.(url, init);
			if (fixture.fault) return faultResponse(fixture.fault, init?.signal);
		}
		if (rpc.method === "initialize") this.session++;
		return fixtureResponse(fixture, rpc, method, this.session);
	}

	private miss(method: string, url: URL): never {
		const message = `Unreplayed request: ${method} ${url.host}${url.pathname}`;
		this.misses.push(message);
		throw new Error(message);
	}

	installGuard(): () => void {
		const fetch = globalThis.fetch;
		const connect = net.Socket.prototype.connect;
		const send = dgram.Socket.prototype.send;
		globalThis.fetch = this.fetch.bind(this);
		const block = (transport: string) => {
			const message = `Unreplayed ${transport} attempt: offline benchmark permits fixture responses only`;
			this.misses.push(message);
			throw new Error(message);
		};
		// Catches node:http, node:https, TLS and alternate fetch clients that bypass global fetch.
		net.Socket.prototype.connect = () => block("socket connection");
		dgram.Socket.prototype.send = () => block("datagram");
		syncBuiltinESMExports();
		return () => {
			globalThis.fetch = fetch;
			net.Socket.prototype.connect = connect;
			dgram.Socket.prototype.send = send;
			syncBuiltinESMExports();
		};
	}

	assertClean(): void {
		assert.deepEqual(this.misses, [], this.misses.join("\n"));
	}
}
