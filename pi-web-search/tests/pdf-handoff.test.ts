import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { disableStoredCredentials } from "../src/env.ts";
import webSearchExtension from "../src/index.ts";
import { applyConfig } from "../src/providers/config.ts";
import { clearPdfSession, withPdfSession } from "../src/read/document.ts";
import { MAX_BODY_BYTES, type PageTransport } from "../src/read/http.ts";
import { readUrls, type UrlReaderOptions } from "../src/read/index.ts";

const origin = "https://fixture.example";
const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const response = (body: Readable, contentType: string) => ({ status: 200, headers: { "content-type": contentType }, body });

function replay(connect: NonNullable<PageTransport["connect"]>): UrlReaderOptions & { fallback: string[] } {
	const fallback: string[] = [];
	return {
		fallback,
		transport: { resolve: async () => [{ address: "1.1.1.1", family: 4 }], connect },
		jinaFetch: async (req) => {
			fallback.push(...req.urls ?? []);
			return assert.fail("PDF URL sent to Jina");
		},
	};
}

function read(owner: string, urls: string[], fixture: UrlReaderOptions, timeoutMs = 2000) {
	const settings = applyConfig("fixture", { fetch: { jinaFallback: true } });
	settings.timeoutMs = timeoutMs;
	return withPdfSession(owner, () => readUrls({ query: "", urls, fetchOnly: true, settings }, fixture));
}

function savedPath(text: string | undefined): string {
	const path = /^PDF saved: (.+\.pdf)\. Read it with: pdftotext -layout /u.exec(text ?? "")?.[1];
	assert.ok(path, text);
	return path;
}

test("URL reads save header-sniffed and MIME-identified PDFs in one private session directory", async (t) => {
	const owner = "pdf-handoff";
	t.after(() => clearPdfSession(owner));
	const mimeOnly = Buffer.from("fixture bytes\n");
	const fixture = replay(async (url) => url.pathname === "/magic"
		? response(Readable.from([pdf.subarray(0, 2), pdf.subarray(2)]), "application/octet-stream")
		: response(Readable.from([mimeOnly]), "application/pdf; charset=binary"));
	const urls = [`${origin}/magic`, `${origin}/paper`];
	const result = await read(owner, urls, fixture);
	const hits = result.searchResults ?? [];
	assert.deepEqual(hits.map(({ url, source }) => ({ url, source })), urls.map((url) => ({ url, source: "local" })));
	const paths = hits.map(({ citedText }) => savedPath(citedText));
	for (const [i, path] of paths.entries()) {
		assert.equal(basename(path), `${createHash("sha256").update(urls[i]).digest("hex")}.pdf`);
		assert.deepEqual(await readFile(path), i === 0 ? pdf : mimeOnly);
		assert.match(hits[i].citedText ?? "", / \(scanned\? ocrmypdf .+ out\.pdf first\)$/u);
		if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
	}
	assert.equal(dirname(paths[0]), dirname(paths[1]));
	if (process.platform !== "win32") assert.equal((await stat(dirname(paths[0]))).mode & 0o777, 0o700);
	assert.deepEqual(fixture.fallback, []);
});

test("oversize PDFs stop at the cap and get a download hint instead of a partial file", async (t) => {
	const owner = "pdf-oversize";
	t.after(() => clearPdfSession(owner));
	const chunk = Buffer.alloc(1024 * 1024);
	pdf.copy(chunk);
	let chunksRead = 0;
	const body = Readable.from((function* () {
		while (chunksRead < 10) { chunksRead++; yield chunk; }
	})());
	const fixture = replay(async (url) => url.pathname === "/large"
		? response(body, "application/octet-stream")
		: response(Readable.from([pdf]), "application/pdf"));
	const large = `${origin}/large`;
	const result = await read(owner, [`${origin}/small`, large], fixture);
	assert.ok(chunksRead > MAX_BODY_BYTES / chunk.length && chunksRead < 10);
	assert.equal(body.destroyed, true);
	const path = savedPath(result.searchResults?.[0].citedText);
	assert.deepEqual(await readdir(dirname(path)), [basename(path)]);
	assert.equal(result.searchResults?.[1].citedText,
		`PDF too large (5 MiB limit). Try: curl -L -o file.pdf '${large}' && pdftotext -layout file.pdf -`);
	assert.deepEqual(fixture.fallback, []);
});

test("a timeout after detecting a PDF does not start Jina", async (t) => {
	const owner = "pdf-timeout";
	t.after(() => clearPdfSession(owner));
	const fixture = replay(async (url) => {
		let first = true;
		const body = new Readable({ read() {
			if (!first) return;
			first = false;
			this.push(pdf);
		} });
		return response(body, url.pathname === "/magic" ? "application/octet-stream" : "application/pdf");
	});
	await assert.rejects(read(owner, [`${origin}/magic`, `${origin}/paper`], fixture, 250), { code: "timeout", retryable: false });
	assert.deepEqual(fixture.fallback, []);
});

test("session_shutdown deletes only the ending session's PDF directory", async (t) => {
	const owner = "pdf-ending";
	const other = "pdf-other";
	t.after(() => { clearPdfSession(owner); clearPdfSession(other); disableStoredCredentials(); });
	let shutdown: ((event: SessionShutdownEvent, ctx: ExtensionContext) => void | Promise<void>) | undefined;
	webSearchExtension({
		on: (name: string, handler: typeof shutdown) => { if (name === "session_shutdown") shutdown = handler; },
		registerTool: () => {},
		registerCommand: () => {},
	} as unknown as ExtensionAPI);
	assert.ok(shutdown);
	const fixture = replay(async () => response(Readable.from([pdf]), "application/pdf"));
	const urls = [`${origin}/paper`];
	const results = await Promise.all([read(owner, urls, fixture), read(other, urls, fixture)]);
	const [ending, remaining] = results.map((result) => dirname(savedPath(result.searchResults?.[0].citedText)));
	assert.notEqual(ending, remaining);
	await shutdown({ type: "session_shutdown", reason: "quit" }, { sessionManager: { getSessionId: () => owner } } as ExtensionContext);
	await assert.rejects(stat(ending), { code: "ENOENT" });
	assert.ok((await stat(remaining)).isDirectory());
});

test("failed PDF directory cleanup does not leave a closed session registered", async (t) => {
	const owner = "pdf-cleanup-failure";
	t.after(() => clearPdfSession(owner));
	const fixture = replay(async () => response(Readable.from([pdf]), "application/pdf"));
	const urls = [`${origin}/paper`];
	const first = await read(owner, urls, fixture);
	const dir = dirname(savedPath(first.searchResults?.[0].citedText));
	t.after(() => rm(dir, { recursive: true, force: true }));

	const cleanup = t.mock.method(fs, "rmSync", () => { throw new Error("cleanup failed"); });
	syncBuiltinESMExports();
	try {
		assert.doesNotThrow(() => clearPdfSession(owner));
		assert.equal(cleanup.mock.callCount(), 1);
	} finally {
		cleanup.mock.restore();
		syncBuiltinESMExports();
	}

	const second = await read(owner, urls, fixture);
	assert.notEqual(dirname(savedPath(second.searchResults?.[0].citedText)), dir);
});
