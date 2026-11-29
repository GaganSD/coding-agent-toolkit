import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { cassettePath, type Provenance } from "./provenance.ts";
import dgram from "node:dgram";
import net from "node:net";

const retrievalScope = new AsyncLocalStorage<boolean>();
export const retrieve = <T>(run: () => T): T => retrievalScope.run(true, run);

type Rpc = { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
type Archive = { provenance: Provenance; records: Record<string, Recording> };
type RecordedFailure = { transportError: "timeout" | "aborted" | "network"; phase: "request" | "body" };
type Recording = RecordedFailure | { status: number; contentType: string; body: string; rpc?: boolean };
const providers = new Set(["mcp.exa.ai", "mcp.grep.app", "search.parallel.ai", "sourcegraph.com", "r.jina.ai", "context7.com"]);
const privateToken = /(?:-----BEGIN [^-]+ PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b|\bBearer\s+[A-Za-z0-9._~-]{16,})/giu;
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export function scrub(text: string, removeQueryStrings = true): string {
	const safe = text.replace(privateToken, "[redacted]")
		.replace(/(\b(?:authorization|x-subscription-token|x-api-key|api_key|mcp-session-id|account[_-]?id)[ "'\t]*[:=][ "'\t]*)(?:Bearer[ \t]+)?[A-Za-z0-9._~-]{8,}/giu, "$1[redacted]")
		.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, "[redacted email]");
	return removeQueryStrings ? safe.replace(/(https?:\/\/[^\s"'<>\\?#]+)\?[^\s"'<>\\#]+/gu, "$1")
		: safe.replace(/([?&](?:access_token|key|api_key|signature|token)=)[^\s&"'<>]+/giu, "$1[redacted]");
}
export const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
	: value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
		.map(([key, child]) => [key, canonical(child)])) : value;

export class Replay {
	readonly misses: string[] = [];
	readonly errors: string[] = [];
	private records: Record<string, Recording>;
	private original = globalThis.fetch;
	private inFlight = new Map<string, Promise<Recording>>();

	private readonly path: string;
	private readonly live: boolean;

	private readonly provenance: Provenance;

	constructor(path: string, live: boolean, provenance: Provenance) {
		this.path = cassettePath(path);
		this.live = live;
		this.provenance = provenance;
		try {
			const archive = JSON.parse(readFileSync(this.path, "utf8")) as Partial<Archive>;
			if (archive?.provenance !== provenance || !archive.records || typeof archive.records !== "object" || Array.isArray(archive.records)) {
				throw new Error("Response cassette provenance is missing or differs. Choose a separate cassette.");
			}
			this.records = archive.records;
		}
		catch (error) {
			if (!live || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			this.records = {};
		}
	}

	save() {
		if (!this.live) return;
		const temporary = this.path + "." + process.pid + ".tmp";
		writeFileSync(temporary, JSON.stringify({ provenance: this.provenance, records: this.records } satisfies Archive, null, 2) + "\n", { mode: 0o600 });
		renameSync(temporary, this.path);
	}

	// The guard spans imports in offline mode and retrieval calls during live model runs.
	install(fallback: "deny" | "model" = "deny") {
		const fetch = globalThis.fetch;
		const connect = net.Socket.prototype.connect;
		const send = dgram.Socket.prototype.send;
		const guarded = () => retrievalScope.getStore() ?? fallback === "deny";
		globalThis.fetch = (input, init) => guarded() ? this.fetch(input, init) : fetch(input, init);
		const miss = this.miss.bind(this);
		net.Socket.prototype.connect = function (...args: unknown[]) {
			return guarded() ? miss("direct socket") : Reflect.apply(connect, this, args);
		};
		dgram.Socket.prototype.send = function (...args: unknown[]) {
			return guarded() ? miss("datagram") : Reflect.apply(send, this, args);
		};
		const restoreDns = [
			guardDns(dns, false, guarded, miss), guardDns(dns.Resolver.prototype, false, guarded, miss),
			guardDns(dnsPromises, true, guarded, miss), guardDns(dnsPromises.Resolver.prototype, true, guarded, miss),
		];
		syncBuiltinESMExports();
		return () => {
			for (const restore of restoreDns) restore();
			syncBuiltinESMExports();
			globalThis.fetch = fetch;
			net.Socket.prototype.connect = connect;
			dgram.Socket.prototype.send = send;
		};
	}

	private miss(reason: string): never {
		this.misses.push(reason);
		throw new Error("Replay miss: " + reason);
	}

	async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const now = Date.now();
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (!providers.has(url.hostname) || url.protocol !== "https:" || url.username || url.password) {
			return this.miss("non-provider request");
		}
		if (["authorization", "x-api-key", "api-key", "x-goog-api-key", "cookie", "proxy-authorization", "x-subscription-token"]
			.some((name) => request.headers.has(name))) return this.miss("credentialed retrieval");
		const raw = await request.clone().text();
		let rpc: Rpc | undefined;
		if (raw.startsWith("{")) {
			const body = JSON.parse(raw) as Rpc;
			if (body.method && (body as { jsonrpc?: string }).jsonrpc === "2.0") rpc = body;
		}
		const parallelArguments = url.hostname === "search.parallel.ai" && rpc?.params?.arguments;
		if (parallelArguments) {
			// Pi supplies attribution metadata per session and model. Evidence
			// replay keys depend on retrieval parameters, which survive a new session.
			delete parallelArguments.session_id;
			delete parallelArguments.model_name;
		}
		if (rpc?.method === "initialize") {
			const version = (rpc.params as { protocolVersion?: string } | undefined)?.protocolVersion ?? "2025-03-26";
			return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "recording", version: "1" } } });
		}
		if (rpc?.method?.startsWith("notifications/") || request.method === "DELETE") return new Response(null, { status: 202 });
		// Both extensions receive the same basic Exa evidence, despite different
		// client metadata, RPC IDs, endpoint option strings and result-count defaults.
		const exa = url.hostname === "mcp.exa.ai" && rpc?.params?.name === "web_search_exa";
		const resultCount = Number(rpc?.params?.arguments?.numResults);
		const overfetch = Number.isInteger(resultCount) && resultCount > 8 ? [resultCount] : [];
		const params = url.hostname === "mcp.exa.ai" && rpc?.params?.name === "web_search_advanced_exa"
			? exaRecencyKey(rpc.params, now) : rpc?.params;
		const policy = request.headers.get("x-parallel-search-config");
		const identity = exa ? [url.hostname, rpc?.params?.name, rpc?.params?.arguments?.query, ...overfetch]
			: [request.method, request.url, rpc ? [rpc.method, params] : raw,
				url.hostname === "search.parallel.ai" ? parallelRecencyKey(policy, now) : policy];
		const key = digest(JSON.stringify(canonical(identity)));
		let record = this.records[key];
		if (!record) {
			if (!this.live) return this.miss(url.hostname + " " + (rpc?.params?.name ?? rpc?.method ?? request.method));
			let pending = this.inFlight.get(key);
			if (!pending) {
				pending = this.record(request, rpc, exa, Boolean(parallelArguments)).finally(() => this.inFlight.delete(key));
				this.inFlight.set(key, pending);
			}
			record = this.records[key] = await pending;
		}
		if ("transportError" in record) {
			const detail = "Recorded transport " + record.transportError + " (" + record.phase + ")";
			this.errors.push(url.hostname + " " + detail);
			const error = record.transportError === "network" ? new TypeError(detail)
				: Object.assign(new Error(detail), { code: record.transportError, retryable: record.transportError === "timeout" });
			if (record.phase === "request" || record.transportError !== "network") throw error;
			return new Response(new ReadableStream({ start(controller) { controller.error(error); } }));
		}
		if (record.status >= 400) this.errors.push(url.hostname + " HTTP " + record.status);
		if (record.rpc && /"error":\s*\{|"isError":true/u.test(record.body)) this.errors.push(url.hostname + " RPC tool error");
		const body = record.rpc ? JSON.stringify({ ...JSON.parse(record.body), id: rpc?.id }) : record.body;
		return new Response(record.status === 204 || record.status === 304 ? null : body, {
			status: record.status, headers: { "content-type": record.contentType },
		});
	}

	private network(input: string | Request, init: RequestInit) {
		return retrievalScope.run(false, () => this.original(input, init));
	}

	private async record(request: Request, rpc: Rpc | undefined, exa: boolean, normalizedParallel: boolean): Promise<Recording> {
		const headers = new Headers(request.headers);
		headers.delete("mcp-session-id");
		let response: Response;
		try {
			response = exa ? await this.network("https://mcp.exa.ai/mcp?tools=web_search_exa", {
			method: "POST", headers, redirect: "error", signal: request.signal,
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "web_search_exa",
				arguments: { query: rpc?.params?.arguments?.query, objective: rpc?.params?.arguments?.query, numResults: Math.max(8, Number(rpc?.params?.arguments?.numResults) || 0) } } }),
		}) : await this.network(request, { headers, redirect: "error", ...(normalizedParallel ? { body: JSON.stringify(rpc) } : {}) });
		} catch (error) { return transportFailure(request, error, "request"); }
		let body: string;
		try { body = await response.text(); }
		catch (error) { return transportFailure(request, error, "body"); }
		const contentType = response.headers.get("content-type") ?? "text/plain";
		if (rpc && response.ok) {
			const data = contentType.includes("text/event-stream") ? body.split("\n").filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trim()).filter(Boolean) : [body];
			for (const frame of data) {
				let reply: { result?: unknown; error?: unknown };
				try { reply = JSON.parse(frame); } catch { continue; }
				if (reply.result !== undefined || reply.error !== undefined) {
					const safe = JSON.parse(JSON.stringify({ result: reply.result, error: reply.error }), (key, value: unknown) =>
						/^(?:auth|sessionId|requestId|accountId|apiKey|token|cookie)$/iu.test(key) ? undefined
							: typeof value === "string" ? scrub(value) : value);
					return { status: response.status, contentType: "application/json", body: JSON.stringify({ jsonrpc: "2.0", ...safe }), rpc: true };
				}
			}
			this.errors.push("Unparseable provider RPC");
		}
		// Keep query strings: callers such as Jina compare the returned page URL to the request.
		return { status: response.status, contentType, body: scrub(body, false) };
	}
}

function guardDns(target: object, promises: boolean, guarded: () => boolean, miss: (reason: string) => never) {
	const methods = target as Record<string, (...args: unknown[]) => unknown>;
	const originals = Object.fromEntries(Object.getOwnPropertyNames(target).filter((key) =>
		/^(?:lookup(?:Service)?|reverse|resolve(?:[A-Z0-9][A-Za-z0-9]*)?)$/u.test(key) && typeof methods[key] === "function")
		.map((key) => [key, methods[key]]));
	for (const [name, original] of Object.entries(originals)) {
		const invoke = function (this: unknown, ...args: unknown[]) {
			return guarded() ? miss("DNS " + name) : Reflect.apply(original, this, args);
		};
		methods[name] = promises ? async function (this: unknown, ...args: unknown[]) { return invoke.apply(this, args); } : invoke;
	}
	return () => { Object.assign(target, originals); };
}

function transportFailure(request: Request, error: unknown, phase: RecordedFailure["phase"]): RecordedFailure {
	const reason = request.signal.aborted ? request.signal.reason : error;
	const record = reason as { code?: string; name?: string } | undefined;
	const transportError = record?.code === "timeout" || record?.name === "TimeoutError" ? "timeout"
		: record?.code === "aborted" || record?.name === "AbortError" ? "aborted" : "network";
	return { transportError, phase };
}

const dayMs = 86_400_000;
const recencyDays = [1, 7, 31, 365];

function exaRecencyKey(params: NonNullable<Rpc["params"]>, now: number) {
	const value = params.arguments?.startPublishedDate;
	if (typeof value !== "string") return params;
	const start = Date.parse(value);
	if (!Number.isFinite(start) || new Date(start).toISOString() !== value) return params;
	// The extension computes this ISO timestamp immediately before the request.
	// Allow a short scheduling gap while keeping other absolute dates exact.
	const days = recencyDays.find((days) => {
		const age = now - start - days * dayMs;
		return age >= 0 && age <= 5_000;
	});
	return days === undefined ? params : { ...params, arguments: { ...params.arguments, startPublishedDate: { relativeDays: days } } };
}

function parallelRecencyKey(header: string | null, now: number): unknown {
	if (!header) return header;
	let policy: { advanced_settings?: { source_policy?: { after_date?: unknown } } } | null;
	try { policy = JSON.parse(header); } catch { return header; }
	const source = policy?.advanced_settings?.source_policy;
	if (typeof source?.after_date !== "string") return header;
	const days = recencyDays.find((days) => new Date(now - days * dayMs).toISOString().slice(0, 10) === source.after_date);
	if (days === undefined) return header;
	source.after_date = { relativeDays: days };
	return policy;
}
