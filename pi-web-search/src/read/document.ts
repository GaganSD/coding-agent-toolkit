import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { sliceText } from "../evidence.ts";
import { providerError } from "../providers/types.ts";
import { MAX_SESSION_PDF_BYTES, MAX_SESSION_PDF_FILES, type Page } from "./http.ts";
import { acquireExtractionSlot } from "./worker-queue.ts";

export const MAX_DOCUMENT_CHARS = 64_000;
const MIN_HTML_CHARS = 120;
const workerFile = new URL("./worker.mjs", import.meta.url);

export interface DocumentText {
	text: string;
	title?: string;
	truncated?: boolean;
	source?: "local" | "github";
}

interface PdfSession { bytes: number; sizes: Map<string, number>; directory?: string; closed?: boolean }
const pdfSessions = new Map<string, PdfSession>();
const pdfScope = new AsyncLocalStorage<PdfSession>();

export function withPdfSession<T>(owner: string | undefined, run: () => T): T {
	if (!owner) return run();
	let session = pdfSessions.get(owner);
	if (!session) pdfSessions.set(owner, session = { bytes: 0, sizes: new Map() });
	return pdfScope.run(session, run);
}

export function clearPdfSession(owner: string): void {
	const session = pdfSessions.get(owner);
	if (!session) return;
	session.closed = true;
	try {
		if (session.directory) rmSync(session.directory, { recursive: true, force: true });
	} catch {
		// Temp directory cleanup is best-effort and must not interrupt shutdown.
	} finally {
		pdfSessions.delete(owner);
	}
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const pdfDownloadHint = (url: URL) => `Try: curl -L -o file.pdf ${shellQuote(url.href)} && pdftotext -layout file.pdf -`;

function pdfHandoff(page: Page, url: URL): string {
	if (page.truncated) return `PDF too large (5 MiB limit). ${pdfDownloadHint(url)}`;
	const size = page.bytes.length;
	if (!size) throw providerError("parse_error", "URL returned an empty PDF.");
	const session = pdfScope.getStore();
	// Standalone reads have no Pi shutdown hook to remove a saved file.
	if (!session) return `PDF not extracted: ${url.href}. Download it and pass it to the model directly.`;
	if (session.closed) throw providerError("aborted", "PDF hand-off stopped because the session ended.");
	const name = `${createHash("sha256").update(url.href).digest("hex")}.pdf`;
	const previous = session.sizes.get(name);
	const nextBytes = session.bytes - (previous ?? 0) + size;
	if (nextBytes > MAX_SESSION_PDF_BYTES) {
		return `Session PDF limit reached (50 MiB). ${pdfDownloadHint(url)}`;
	}
	if (previous === undefined && session.sizes.size >= MAX_SESSION_PDF_FILES) {
		return `Session PDF limit reached (${MAX_SESSION_PDF_FILES} files). ${pdfDownloadHint(url)}`;
	}

	let path: string | undefined;
	try {
		// mkdtemp creates the directory with mode 0700.
		session.directory ??= mkdtempSync(join(tmpdir(), "pi-web-search-pdf-"));
		path = join(session.directory, name);
		writeFileSync(path, page.bytes, { mode: 0o600 });
	} catch {
		if (path !== undefined) {
			try { rmSync(path, { force: true }); } catch { /* Retry directory cleanup at shutdown. */ }
			// The failed write may have truncated an existing PDF.
			session.sizes.delete(name);
			session.bytes -= previous ?? 0;
		}
		throw providerError("parse_error", "Could not save the PDF to a temporary file.");
	}
	session.bytes = nextBytes;
	session.sizes.set(name, size);
	const file = shellQuote(path);
	return `PDF saved: ${path}. Read it with: pdftotext -layout ${file} - (scanned? ocrmypdf ${file} out.pdf first)`;
}

export function textOf(page: Page): string {
	const charset = /(?:^|;)\s*charset=["']?([\w-]+)/iu.exec(page.contentType)?.[1] ?? "utf-8";
	let decoder: TextDecoder;
	try { decoder = new TextDecoder(charset); } catch { decoder = new TextDecoder("utf-8"); }
	return decoder.decode(page.bytes, { stream: page.truncated });
}

export async function documentFromPage(
	page: Page,
	url: URL,
	signal: AbortSignal,
	rawFile = false,
	slotHeld = false,
): Promise<DocumentText> {
	const mime = page.contentType.split(";")[0].trim().toLowerCase();
	if (page.pdf) return { text: pdfHandoff(page, url), source: "local" };
	const text = textOf(page);
	const base = page.url ?? url;
	if (mime === "text/html" || mime === "application/xhtml+xml" || (!mime && /^\s*<(?:!doctype\s+html|html|head|body)\b/iu.test(text))) {
		const html = await extract(text, signal, slotHeld, base.href);
		if (!page.truncated && html.text.replace(/\s/gu, "").length < MIN_HTML_CHARS) {
			throw providerError("parse_error", "The HTML page has too little readable text and may require JavaScript.", { retryable: true });
		}
		return { ...html, source: "local", truncated: html.truncated || page.truncated };
	}
	const textMime = !mime || mime.startsWith("text/") || /^(?:application\/(?:[\w.+-]*\+)?(?:json|xml|yaml|javascript))$/u.test(mime);
	if ((!textMime && !rawFile) || text.includes("\0")) {
		throw providerError("parse_error", "The URL returned a file format the local reader cannot extract.");
	}
	return {
		text: mime === "text/markdown" || /\.(?:md|markdown)$/iu.test(base.pathname) ? cleanMarkdown(text, base.href) : text,
		source: "local",
		truncated: page.truncated,
	};
}

const CODE_TOKEN_PREFIX = "\uE000pi-web-search-";
const EMPTY_TAG_PASSES = 8;

/** Keep readable Markdown links that point at absolute HTTP(S) targets; images stay removed. */
export function cleanMarkdown(text: string, baseUrl?: string): string {
	if (!text.includes("[") && !text.includes("<")) return text;
	const blocks: string[] = [];
	const protectedFences = protectFencedCode(text, blocks);
	const inline: string[] = [];
	let body = protectedFences.replace(/(`{1,24})[^`]{0,2048}\1/gu,
		(full) => placeholder(inline, full, "inline"));

	const definitions = new Map<string, string | undefined>();
	body = body.split("\n").map((line) => {
		const match = /^ {0,3}\[([^\]\n]{1,256})\]:\s*(.*)$/u.exec(line);
		if (!match) return line;
		definitions.set(labelKey(match[1]), definitionTarget(match[2], baseUrl));
		return "";
	}).join("\n");

	body = body.replace(/(!?)\[((?:[^[\]\n]|\[[^[\]\n]{0,512}\]){0,512})\]\(\s*(?:<([^>\n]*)>|([^()\s\n]+(?:\([^()\n]*\)[^()\s\n]*)*))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/gu,
		(_full, image: string | undefined, label: string, angle?: string, plain?: string) => {
			if (image) return "";
			const target = safeLinkTarget(angle ?? plain ?? "", baseUrl);
			const shown = cleanMarkdown(label, baseUrl);
			if (!shown.trim()) return "";
			return target === undefined ? shown : `[${shown}](${target})`;
		});
	body = body.replace(/(!?)\[((?:[^[\]\n]|\[[^[\]\n]{0,512}\]){0,512})\]\[([^\]\n]{0,256})\]/gu,
		(full, image: string | undefined, label: string, reference: string) => {
			if (image) return "";
			const key = labelKey(reference || label);
			if (!definitions.has(key)) return full;
			const target = definitions.get(key);
			const shown = cleanMarkdown(label, baseUrl);
			if (!shown.trim()) return "";
			return target === undefined ? shown : `[${shown}](${target})`;
		});
	body = body.replace(/(!?)\[((?:[^[\]\n]|\[[^[\]\n]{0,512}\]){0,512})\](?![([])/gu,
		(full, image: string | undefined, label: string) => {
			if (image) return "";
			const key = labelKey(label);
			if (!definitions.has(key)) return full;
			const target = definitions.get(key);
			const shown = cleanMarkdown(label, baseUrl);
			if (!shown.trim()) return "";
			return target === undefined ? shown : `[${shown}](${target})`;
		});

	// Autolinks are already links; mail links keep their address as the label.
	body = body.replace(/<(https?:\/\/[^<>\s]+)>/giu, (_full, target: string) => `<${safeLinkTarget(target, baseUrl) ?? target}>`);
	body = body.replace(/<mailto:([^<>\s]+)>/giu, "$1");
	body = body.replace(/<([^<>\s]+)>/gu, (full, target: string) =>
		/^(?:javascript|data):/iu.test(target) ? "" : full);

	body = body.replace(/<picture\b[^>]*>[\s\S]*?<\/picture\s*>/giu, "");
	body = body.replace(/<\/?(?:img|source)\b[^<>]*>/giu, "");
	body = body.replace(/<a\b([^<>]*)>([\s\S]*?)<\/a\s*>/giu, (_full, attrs: string, content: string) => {
		const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu.exec(attrs);
		if (!href) return `<a${attrs}>${content}</a>`;
		const target = safeLinkTarget(href[1] ?? href[2] ?? href[3] ?? "", baseUrl);
		if (target === undefined) return content;
		const kept = attrs.replace(href[0], `href="${target.replaceAll('"', "&quot;")}"`);
		return `<a${kept}>${content}</a>`;
	});
	// A few passes clear the usual nesting; the cap and the [^<>] bound keep hostile input linear.
	for (let pass = 0, previous = ""; pass < EMPTY_TAG_PASSES && previous !== body; pass++) {
		previous = body;
		body = body.replace(/<([a-z][a-z0-9:-]*)\b[^<>]*>\s*<\/\1\s*>/giu, "");
	}

	for (const [token, value] of [...inline.map((value, index) => [placeholderValue("inline", index), value] as const)].reverse()) {
		body = body.split(token).join(value);
	}
	for (const [token, value] of [...blocks.map((value, index) => [placeholderValue("fence", index), value] as const)].reverse()) {
		body = body.split(token).join(value);
	}
	return body;
}

function protectFencedCode(text: string, blocks: string[]): string {
	const output: string[] = [];
	let current: string[] | undefined;
	let fence: string | undefined;
	const flush = () => {
		if (!current) return;
		output.push(placeholder(blocks, current.join("\n"), "fence"));
		current = undefined;
	};
	for (const line of text.split("\n")) {
		const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
		if (!fence) {
			if (marker) {
				fence = marker;
				current = [line];
			} else if (/^(?: {4}|\t)/u.test(line)) {
				// Indented code blocks keep their text exactly, like fenced ones.
				output.push(placeholder(blocks, line, "fence"));
			} else output.push(line);
			continue;
		}
		current!.push(line);
		if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
			flush();
			fence = undefined;
		}
	}
	flush();
	return output.join("\n");
}

const placeholderValue = (kind: string, index: number) => `${CODE_TOKEN_PREFIX}${kind}-${index}\uE001`;
function placeholder(values: string[], value: string, kind: string): string {
	const index = values.push(value) - 1;
	return placeholderValue(kind, index);
}

function labelKey(label: string) {
	return label.trim().replace(/\s+/gu, " ").toLowerCase();
}

function definitionTarget(value: string, baseUrl?: string): string | undefined {
	const trimmed = value.trim();
	const angled = /^<([^>]*)>/u.exec(trimmed)?.[1];
	return safeLinkTarget(angled ?? trimmed.split(/\s+/u)[0] ?? "", baseUrl);
}

function safeLinkTarget(value: string, baseUrl?: string): string | undefined {
	const target = value.trim();
	if (!target || target.startsWith("#")) return;
	if (/^https?:\/\//iu.test(target)) {
		try {
			const url = new URL(target);
			return url.protocol === "http:" || url.protocol === "https:" ? target : undefined;
		} catch { return; }
	}
	try {
		const url = new URL(target, baseUrl);
		return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
	} catch { return; }
}

async function extract(text: string, signal: AbortSignal, slotHeld: boolean, baseUrl: string): Promise<DocumentText> {
	signal.throwIfAborted();
	const release = slotHeld ? undefined : await acquireExtractionSlot(signal);
	try {
		signal.throwIfAborted();
		return await new Promise((resolve, reject) => {
			// Parsing stays off the event loop, so a complex page cannot delay cancellation.
			const worker = new Worker(workerFile, {
				workerData: { text, maxChars: MAX_DOCUMENT_CHARS, baseUrl },
				execArgv: [],
				resourceLimits: { maxOldGenerationSizeMb: 192 },
				env: {},
				stdout: true,
				stderr: true,
			});
			worker.stdout.resume();
			worker.stderr.resume();
			let message: DocumentText | null | undefined;
			const finish = () => {
				signal.removeEventListener("abort", abort);
				if (signal.aborted) reject(signal.reason);
				else if (message) resolve(message);
				else reject(providerError("parse_error", "Local HTML extraction failed."));
			};
			const abort = () => { void worker.terminate(); };
			worker.once("message", (value: DocumentText | null) => { message = value; });
			// A crash, such as the heap limit, still ends in exit, which rejects the read.
			worker.on("error", () => {});
			worker.once("exit", finish);
			signal.addEventListener("abort", abort, { once: true });
			if (signal.aborted) abort();
		});
	} finally {
		release?.();
	}
}

export function capDocument(text: string): DocumentText {
	const clipped = sliceText(text, MAX_DOCUMENT_CHARS);
	return { text: clipped, truncated: clipped.length < text.length };
}
