import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { gzipSync } from "node:zlib";
import type { IncomingHttpHeaders } from "node:http";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applyConfig } from "../src/providers/config.ts";
import { jinaFetch } from "../src/providers/jina.ts";
import type { SearchRequest } from "../src/providers/index.ts";
import { readUrls, type UrlReaderOptions } from "../src/read/index.ts";
import { cleanMarkdown, documentFromPage } from "../src/read/document.ts";
import { fetchPinnedPage, MAX_BODY_BYTES, pinnedRequestOptions, type PageTransport } from "../src/read/http.ts";
import { search } from "../src/search.ts";
import { acquireExtractionSlot } from "../src/read/worker-queue.ts";
import { OUTPUT_BUDGET_CHARS } from "../src/format.ts";

const origin = "https://fixture.example";
const address = { address: "1.1.1.1", family: 4 };
const request = (urls: string[], config: Parameters<typeof applyConfig>[1] = {}): SearchRequest => ({
	query: "", urls, fetchOnly: true, settings: applyConfig("fixture", { timeoutMs: 2000, ...config }),
});
const response = (content: string | Buffer | Readable, contentType = "text/plain", status = 200, headers: IncomingHttpHeaders = {}) => ({
	status,
	headers: { "content-type": contentType, ...headers },
	body: content instanceof Readable ? content : Readable.from([Buffer.from(content)]),
});

function replay(serve: NonNullable<PageTransport["connect"]>): UrlReaderOptions & { requests: string[]; fallback: string[] } {
	const requests: string[] = [];
	const fallback: string[] = [];
	return {
		requests,
		fallback,
		transport: {
			resolve: async () => [address],
			connect: async (url, ip, headers, signal) => {
				assert.deepEqual(ip, address);
				requests.push(url.href);
				return serve(url, ip, headers, signal);
			},
		},
		githubToken: () => undefined,
		runGh: async () => undefined,
		jinaFetch: (req) => jinaFetch(req, { fetchImpl: async (url) => {
			fallback.push(url);
			const target = url.slice("https://r.jina.ai/".length);
			return Response.json({ data: { url: target, content: "Jina fixture content" } });
		} }),
	};
}

test("URL tool reads Markdown and an HTML article locally with one Accept header and no Jina", async () => {
	const markdown = "# Markdown\n\n[reference](https://links.example/a) [relative](guide/page) [fragment](#top) [mail](mailto:user@example.test) [script](javascript:alert(1))\n![image](https://images.example/a.png)\n[![image](https://images.example/wrapped.png)](https://links.example/wrapped)\n<a href='https://links.example/raw'>raw HTML link</a>\n";
	const html = `<!DOCTYPE html><html><head><title>Local article</title></head><body><article>
	<h1>Sample article</h1><p>${"These are the relevant words in a locally fetched article. ".repeat(8)}</p>
	<a href="https://links.example/b">Anchor label</a><a href="/relative/page">Relative label</a><a href="#fragment">Fragment label</a><img src="https://images.example/b.png"><script>script text</script>
	</article></body></html>`;
	const fixture = replay(async (url, _ip, headers) => {
		const accept = new Headers(headers).get("accept");
		assert.match(accept ?? "", /^text\/markdown(?:[,;]|$)/);
		assert.match(accept ?? "", /\btext\/html\b/);
		if (url.pathname === "/markdown") return response(markdown, "text/markdown; charset=utf-8");
		assert.equal(url.pathname, "/article");
		return response(html, "text/html");
	});
	const context = { sessionManager: { getSessionId: () => "local-reading-fixture" } } as ExtensionContext;
	const result = await search("test", { urls: [`${origin}/markdown`, `${origin}/article`] }, undefined, undefined, context, {
		readUrls: async (req) => {
			const documents = await readUrls(req, fixture);
			const markdownText = documents.searchResults?.[0].citedText ?? "";
			assert.match(markdownText, /\[reference\]\(https:\/\/links\.example\/a\)/u);
			assert.match(markdownText, /\[relative\]\(https:\/\/fixture\.example\/guide\/page\)/u);
			assert.match(markdownText, /fragment/u, "fragment-only targets keep their labels");
			assert.match(markdownText, /mail/u, "mailto targets keep their labels");
			assert.match(markdownText, /script/u, "javascript targets keep their labels");
			assert.match(markdownText, /<a href="https:\/\/links\.example\/raw">raw HTML link<\/a>/u);
			assert.doesNotMatch(markdownText, /images\.example|!\[|#top|mailto:|javascript:/u);
			assert.equal(documents.searchResults?.[1].title, "Local article");
			const article = documents.searchResults?.[1].citedText ?? "";
			assert.match(article, /# Sample article[\s\S]+\[Anchor label\]\(https:\/\/links\.example\/b\)/u);
			assert.match(article, /\[Relative label\]\(https:\/\/fixture\.example\/relative\/page\)/u);
			assert.match(article, /Fragment label/u, "fragment-only HTML targets keep their labels");
			assert.doesNotMatch(article, /script text|images\.example|#fragment/u);
			assert.deepEqual(documents.searchResults?.map(({ type, source }) => ({ type, source })), [
				{ type: "content", source: "local" }, { type: "content", source: "local" },
			]);
			return documents;
		},
	});
	assert.equal(result.isError, false);
	assert.deepEqual(fixture.fallback, []);
	assert.equal(result.details.urlsRead, 2);
	assert.deepEqual(result.details.attempted, ["local"]);
});

test("URL-only reads share the output budget instead of emitting only 400-character previews", async () => {
	const page = "evidence ".repeat(1_145).slice(0, 9_160);
	const context = { sessionManager: { getSessionId: () => "url-preview-budget" } } as ExtensionContext;
	const read = (urls: string[]) => ({
		text: "", providerKind: "local" as const,
		searchResults: urls.map((url) => ({ url, title: url, source: "local", type: "content", citedText: page })),
		sources: urls.map((url) => ({ url, title: url })),
	});
	const one = await search("test", { urls: [`${origin}/one`] }, undefined, undefined, context, {
		readUrls: async () => read([`${origin}/one`]),
	});
	assert.equal(one.isError, false);
	const oneText = one.content[0].type === "text" ? one.content[0].text : "";
	const onePreview = /Preview: (\d+) of (\d+) chars/u.exec(oneText);
	assert.ok(onePreview, "the long page is previewed instead of omitted");
	assert.ok(Number(onePreview[1]) > 400, `single URL gets a larger share than 400 (${onePreview[1]})`);
	assert.equal(Number(onePreview[2]), page.length);
	assert.ok(oneText.length <= OUTPUT_BUDGET_CHARS);

	const twoUrls = [`${origin}/one`, `${origin}/two`];
	const two = await search("test", { urls: twoUrls }, undefined, undefined, context, {
		readUrls: async () => read(twoUrls),
	});
	assert.equal(two.isError, false);
	const twoText = two.content[0].type === "text" ? two.content[0].text : "";
	const previews = [...twoText.matchAll(/Preview: (\d+) of (\d+) chars/gu)].map((match) => Number(match[1]));
	assert.equal(previews.length, 2, "both URL shares are rendered");
	assert.ok(previews.every((shown) => shown > 400));
	assert.ok(Math.abs(previews[0] - previews[1]) < 1_000, `shares stay even (${previews.join(", ")})`);
	assert.ok(twoText.length <= OUTPUT_BUDGET_CHARS);
});

test("GitHub Markdown keeps HTTP links and removes image-only empty HTML blocks", async () => {
	const base = "https://github.com/empty/fixture";
	const api = "https://api.github.com/repos/empty/fixture";
	const readme = `<p align="center">\n  <img src="logo.png" alt="logo">\n</p>\n\n[Guide](https://example.test/guide)\n[Relative](docs/guide)\n[script](javascript:alert(1))\n[mail](mailto:user@example.test)\n[fragment](#top)\n![inline](image.png)\n<p align="center">![only image](logo.png)</p>\n`;
	const fixture = replay(async (url) => {
		switch (url.href) {
			case api: return response('{"private":false,"visibility":"public","full_name":"empty/fixture"}', "application/json");
			case `${api}/contents`: return response("[]", "application/json");
			case `${api}/readme`: return response(readme, "application/vnd.github.raw+json");
			default: throw new Error(`Unreplayed request ${url.href}`);
		}
	});
	const result = await readUrls(request([base]), fixture);
	const text = result.searchResults?.[0]?.citedText ?? "";
	assert.match(text, /\[Guide\]\(https:\/\/example\.test\/guide\)/u);
	assert.match(text, /\[Relative\]\(https:\/\/github\.com\/empty\/fixture\/blob\/HEAD\/docs\/guide\)/u);
	assert.match(text, /script/u, "javascript targets keep their labels");
	assert.match(text, /mail/u, "mailto targets keep their labels");
	assert.match(text, /fragment/u, "fragment-only targets keep their labels");
	assert.doesNotMatch(text, /!\[|<img|<p\b|logo\.png|javascript:|mailto:|#top/iu);
});

test("Structural extraction retains readable sections when Readability drops most of the page", async () => {
	const article = "Concise article text with a specific explanation and useful evidence. ".repeat(10);
	const reference = "Long API field reference visible to the user. ".repeat(35);
	const html = `<html><body><main><article><p>${article}</p></article>
		<form><label>${reference}</label></form></main></body></html>`;
	const fixture = replay(async () => response(html, "text/html"));
	const result = await readUrls(request([origin]), fixture);
	assert.match(result.searchResults?.[0].citedText ?? "", /Concise article text[\s\S]+Long API field reference/u);
	assert.deepEqual(fixture.fallback, []);
});

test("extraction slots serialize and cancellation leaves the queue", async () => {
	const first = await acquireExtractionSlot();
	let acquired = false;
	const pending = acquireExtractionSlot().then((release) => {
		acquired = true;
		return release;
	});
	await Promise.resolve();
	assert.equal(acquired, false);
	first();
	const second = await pending;
	assert.equal(acquired, true);
	const controller = new AbortController();
	const queued = acquireExtractionSlot(controller.signal);
	controller.abort(new Error("stop"));
	await assert.rejects(queued, /stop/u);
	second();
	const third = await acquireExtractionSlot();
	third();
});

test("PDFs are not extracted and are not sent to Jina", async () => {
	const pdf = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
	const fixture = replay(async (url) => response(pdf, url.pathname === "/magic" ? "application/octet-stream" : "application/pdf"));
	const urls = [`${origin}/magic`, `${origin}/paper.pdf`];
	const result = await readUrls(request(urls), fixture);
	assert.deepEqual(result.searchResults?.map(({ url, source, citedText }) => ({ url, source, citedText })), urls.map((url) => ({
		url, source: "local", citedText: `PDF not extracted: ${url}. Download it and pass it to the model directly.`,
	})));
	assert.deepEqual(fixture.fallback, []);
});

test("GitHub routes blob, repository, tree, PR and issue reads without visiting Jina", async () => {
	const base = "https://github.com/versioned/fixture";
	const api = "https://api.github.com/repos/versioned/fixture";
	const raw = "https://raw.githubusercontent.com/versioned/fixture/main/readme.md";
	const publicRepository = () => response('{"private":false,"visibility":"public","full_name":"versioned/fixture"}', "application/json");
	const fixture = replay(async (url, _address, headers) => {
		switch (url.href) {
			case raw:
				assert.equal(headers.Authorization, undefined);
				return response("Raw Markdown");
			case api:
				assert.equal(headers.Authorization, "Bearer fixture-secret");
				return publicRepository();
			case `${api}/contents?ref=main`:
			case `${api}/contents`:
			case `${api}/contents/docs?ref=main`:
				assert.equal(headers.Authorization, "Bearer fixture-secret");
				return response('[{"name":"guide.md","type":"file"},{"name":"v1","type":"dir"}]', "application/json");
			case `${api}/readme`:
			case `${api}/readme/docs?ref=main`:
				assert.equal(headers.Authorization, "Bearer fixture-secret");
				assert.equal(headers.Accept, "application/vnd.github.raw+json");
				return response("[README label](https://links.example/private)");
			case `${api}/pulls/7`:
				assert.equal(headers.Authorization, undefined);
				return response(JSON.stringify({ title: "REST PR", body: "Fixes issue", state: "closed", html_url: `${base}/pull/7` }), "application/json");
			case `${api}/issues/8`:
				assert.equal(headers.Authorization, undefined);
				return response(JSON.stringify({ title: "REST issue", body: "Report", state: "open", html_url: `${base}/issues/8` }), "application/json");
			default: throw new Error(`Unreplayed request ${url.href}`);
		}
	});
	fixture.githubToken = () => "fixture-secret";
	const urls = [`${base}/blob/main/readme.md#L2`, base, `${base}/tree/main/docs`, `${base}/pull/7`, `${base}/issues/8`];
	const result = await readUrls(request(urls), fixture);
	assert.equal(result.searchResults?.length, urls.length);
	assert.deepEqual(result.searchResults?.map((hit) => hit.url), urls);
	assert.ok(result.searchResults?.every((hit) => hit.source === "github" && hit.type === "content"));
	assert.equal(result.searchResults?.[0].citedText, "Raw Markdown");
	for (const hit of [result.searchResults?.[1], result.searchResults?.[2]]) {
		assert.match(hit?.citedText ?? "", /guide\.md[\s\S]+v1\/[\s\S]+\[README label\]\(https:\/\/links\.example\/private\)/u);
	}
	assert.match(result.searchResults?.[3].citedText ?? "", /REST PR[\s\S]+Pull request #7 \(closed\)[\s\S]+Fixes issue/u);
	assert.match(result.searchResults?.[4].citedText ?? "", /REST issue[\s\S]+Issue #8 \(open\)[\s\S]+Report/u);
	assert.deepEqual(fixture.fallback, []);

	const ghFixture = replay(async (url) => {
		assert.equal(url.href, api, "the CLI path only requests public repository metadata via REST");
		return publicRepository();
	});
	const commands: string[][] = [];
	ghFixture.runGh = async (args, token) => {
		assert.equal(token, undefined, "content reads must not pass a credential to gh");
		commands.push(args);
		return JSON.stringify({ title: "CLI fixture", state: "MERGED", body: "CLI evidence", url: args[2] });
	};
	const gh = await readUrls(request(urls.slice(3)), ghFixture);
	assert.deepEqual(commands, [
		["pr", "view", urls[3], "--json", "title,body,state,url"],
		["issue", "view", urls[4], "--json", "title,body,state,url"],
	]);
	assert.match(gh.searchResults?.[0].citedText ?? "", /CLI fixture[\s\S]+\(merged\)[\s\S]+CLI evidence/u);
	assert.deepEqual(ghFixture.requests, [api, api]);
	assert.deepEqual(ghFixture.fallback, []);
});

test("GitHub site routes outside repositories use the ordinary reader", async () => {
	const url = "https://github.com/topics/typescript";
	const fixture = replay(async (target) => {
		assert.equal(target.href, url);
		return response(`<html><body><article><h1>TypeScript topic</h1><p>${"A readable public topic page. ".repeat(8)}</p></article></body></html>`, "text/html");
	});
	const result = await readUrls(request([url]), fixture);
	assert.equal(result.searchResults?.[0]?.source, "local");
	assert.match(result.searchResults?.[0]?.citedText ?? "", /TypeScript topic/u);
});

test("text mentioning the PDF signature is not treated as a PDF", async () => {
	const fixture = replay(async () => response("# Guide\n\nThe `%PDF-` marker identifies PDF files.", "text/markdown"));
	const result = await readUrls(request([origin]), fixture);
	assert.equal(result.searchResults?.[0]?.source, "local");
	assert.match(result.searchResults?.[0]?.citedText ?? "", /%PDF-/u);
	assert.doesNotMatch(result.searchResults?.[0]?.citedText ?? "", /PDF not extracted/u);
});

test("aborting an active HTML extraction preserves the abort reason", async () => {
	const controller = new AbortController();
	const html = `<html><body><article>${"<p>paragraph text</p>".repeat(200_000)}</article></body></html>`;
	const pending = documentFromPage({
		bytes: Buffer.from(html), contentType: "text/html", truncated: false,
	}, new URL(origin), controller.signal);
	setTimeout(() => controller.abort(new Error("extraction stopped")), 0);
	await assert.rejects(pending, /extraction stopped/u);
});

test("GitHub credentials cannot expose a private repository or a mismatched item", async () => {
	const base = "https://github.com/versioned/fixture";
	const api = "https://api.github.com/repos/versioned/fixture";
	const fixture = replay(async (url, _address, headers) => {
		assert.equal(url.href, api);
		assert.equal(headers.Authorization, "Bearer fixture-secret");
		return response('{"private":true,"full_name":"versioned/fixture"}', "application/json");
	});
	fixture.githubToken = () => "fixture-secret";
	fixture.runGh = async () => assert.fail("A private repository must not invoke gh");
	for (const path of ["", "/tree/main", "/pull/7", "/issues/8"]) {
		await assert.rejects(readUrls(request([base + path]), fixture), /verified public repository/u);
	}
	assert.deepEqual(fixture.fallback, []);

	const different = replay(async (url) => {
		assert.equal(url.href, api);
		return response('{"private":false,"full_name":"versioned/fixture"}', "application/json");
	});
	different.runGh = async () => JSON.stringify({ title: "Unrelated content", url: "https://github.com/other/repo/pull/7" });
	await assert.rejects(readUrls(request([`${base}/pull/7`]), different), /different issue or pull request/u);
	assert.deepEqual(different.fallback, []);
});

test("Jina fallback is URL-specific and restricted to retryable local outcomes", async () => {
	const fixture = replay(async (url) => {
		if (url.pathname === "/shell") return response("<html><body><div id=app></div><script>loadPage()</script></body></html>", "text/html");
		if (url.pathname === "/denied") return response("forbidden", "text/plain", 403);
		if (url.pathname === "/busy") return response("busy", "text/plain", 429);
		if (url.pathname === "/broken") return response("broken", "text/plain", 503);
		if (url.pathname === "/missing") return response("not found", "text/plain", 404);
		return response("local content");
	});
	const paths = ["/shell", "/ok", "/denied", "/missing", "/busy", "/broken"];
	const result = await readUrls(request(paths.map((path) => origin + path)), fixture);
	assert.deepEqual(result.searchResults?.map((hit) => hit.source), ["jina", "local", "jina", "jina", "jina"]);
	assert.deepEqual(new Set(fixture.fallback), new Set(["/shell", "/denied", "/busy", "/broken"].map((path) => "https://r.jina.ai/" + origin + path)));
	assert.match(result.warnings?.join("\n") ?? "", /URL 4: URL returned HTTP 404/u);

	fixture.fallback.length = 0;
	await assert.rejects(readUrls(request([`${origin}/denied`], { fetch: { jinaFallback: false } }), fixture),
		/HTTP 403.*Jina fallback is disabled by fetch\.jinaFallback/u);
	assert.deepEqual(fixture.fallback, []);
});

test("Reader honors the 5 MiB streamed cap and the character cap", async () => {
	const chunk = Buffer.alloc(1024 * 1024, "a");
	let chunksRead = 0;
	const fixture = replay(async (url) => {
		if (url.pathname === "/gzip") return response(gzipSync(Buffer.concat(Array(6).fill(chunk))), "text/plain", 200, { "content-encoding": "gzip" });
		return response(Readable.from((function* () {
			while (chunksRead < 10) { chunksRead++; yield chunk; }
		})()));
	});
	const result = await readUrls(request([`${origin}/large`, `${origin}/gzip`]), fixture);
	assert.ok(chunksRead < 10);
	for (const hit of result.searchResults ?? []) {
		assert.equal(hit.status, "provider_excerpt_clipped");
		assert.equal(hit.citedText?.length, 64_000);
	}
	assert.ok(result.warnings?.every((warning) => warning.includes("5 MiB")));
	assert.deepEqual(fixture.fallback, []);
});

test("Public-address validation blocks non-public literals and mixed DNS answers before opening a socket", async () => {
	const fixture = replay(async () => assert.fail("Blocked URL opened a connection"));
	fixture.transport!.resolve = async () => [address, { address: "192.168.1.9", family: 4 }];
	for (const url of [
		"http://127.1", "http://2130706433", "http://10.1.2.3", "http://100.100.100.200", "http://172.16.0.1",
		"http://192.168.0.1", "http://169.254.169.254", "http://168.63.129.16", "http://metadata.google.internal",
		"http://[::1]", "http://[fc00::1]", "http://[fe80::1]", "http://[::ffff:169.254.169.254]", "http://[64:ff9b::a9fe:a9fe]",
		"http://[2002:7f00:1::]", "http://localhost", "http://host.local", origin,
	]) {
		await assert.rejects(readUrls(request([url]), fixture), { code: "blocked_private_network", message: /blocked a non-public network address/u }, url);
	}
	assert.deepEqual(fixture.requests, []);
	assert.deepEqual(fixture.fallback, []);
});

test("Redirects revalidate each address, and the socket lookup uses only the validated address", async () => {
	const signal = new AbortController().signal;
	let lookups = 0;
	const hits: string[] = [];
	const transport: PageTransport = {
		resolve: async () => [++lookups === 1 ? address : { address: "127.0.0.1", family: 4 }],
		connect: async (url, ip, headers) => {
			hits.push(url.href);
			assert.equal(lookups, 1, "only the validation stage used DNS");
			const options = pinnedRequestOptions(ip, headers, signal);
			assert.equal(options.agent, false);
			assert.equal(options.autoSelectFamily, false);
			options.lookup?.(url.hostname, { family: 4 }, (error, validated, family) => {
				assert.ifError(error);
				assert.equal(validated, address.address);
				assert.equal(family, address.family);
			});
			return response("", "text/plain", 302, { location: "/next" });
		},
	};
	await assert.rejects(fetchPinnedPage(new URL(origin), signal, transport), { code: "blocked_private_network", message: /blocked a non-public network address/u });
	assert.deepEqual(hits, [origin + "/"]);
	assert.equal(lookups, 2, "the redirect DNS answer was validated independently");

	const fixture = replay(async () => response("", "text/plain", 302, { location: "http://169.254.169.254/metadata" }));
	await assert.rejects(readUrls(request([origin]), fixture), { code: "blocked_private_network", message: /blocked a non-public network address/u });
	assert.deepEqual(fixture.requests, [origin + "/"]);
	assert.deepEqual(fixture.fallback, []);
});

test("Redirect hop count and authorization are bounded across origins", async () => {
	const signal = new AbortController().signal;
	const headersSeen: string[] = [];
	const fixture = replay(async (url, _ip, headers) => {
		headersSeen.push(headers.Authorization ?? "");
		return response("", "text/plain", 302, { location: url.hostname === "fixture.example" ? "https://redirect.example" : "/next" });
	});
	await assert.rejects(fetchPinnedPage(new URL(origin), signal, fixture.transport, { Authorization: "Bearer fixture-secret" }), /5 redirects/u);
	assert.deepEqual(headersSeen, ["Bearer fixture-secret", "", "", "", "", ""]);
	assert.equal(fixture.requests.length, 6);
});

test("Cancellation destroys a pending body and never starts Jina", async () => {
	const controller = new AbortController();
	const body = new Readable({ read() {} });
	let started = false;
	const fixture = replay(async () => {
		started = true;
		setImmediate(() => controller.abort());
		return response(body);
	});
	await assert.rejects(readUrls({ ...request([origin]), signal: controller.signal }, fixture), { code: "aborted" });
	assert.equal(started, true);
	assert.equal(body.destroyed, true);
	assert.deepEqual(fixture.fallback, []);
});

test("A local timeout can use the remaining deadline only after address validation", async () => {
	const fixture = replay(async () => response(new Readable({ read() {} })));
	const req = request([origin]);
	req.settings.timeoutMs = 120;
	const result = await readUrls(req, fixture);
	assert.equal(result.searchResults?.[0].source, "jina");
	assert.deepEqual(fixture.fallback, ["https://r.jina.ai/" + origin + "/"]);

	fixture.fallback.length = 0;
	fixture.transport!.resolve = async () => await new Promise(() => {});
	await assert.rejects(readUrls(req, fixture), { code: "timeout" });
	assert.deepEqual(fixture.fallback, []);
});

test("An exactly 5 MiB streamed response is not marked download-clipped", async () => {
	const fixture = replay(async () => response(Buffer.alloc(MAX_BODY_BYTES, "a")));
	const page = await fetchPinnedPage(new URL(origin), new AbortController().signal, fixture.transport);
	assert.equal(page.bytes.length, MAX_BODY_BYTES);
	assert.equal(page.truncated, false);
});

test("Compressed input is clipped even when its decoded size fits the byte cap", async () => {
	const encoded = gzipSync(Buffer.alloc(MAX_BODY_BYTES, "a"), { level: 0 });
	assert.ok(encoded.length > MAX_BODY_BYTES);
	const fixture = replay(async () => response(encoded, "text/plain", 200, { "content-encoding": "gzip" }));
	const page = await fetchPinnedPage(new URL(origin), new AbortController().signal, fixture.transport);
	assert.equal(page.truncated, true);
	assert.ok(page.bytes.length > 0 && page.bytes.length < MAX_BODY_BYTES);
});

test("Decoded expansion stops at the byte cap without a stream error", async () => {
	const decoded = Buffer.alloc(MAX_BODY_BYTES + 1, "a");
	const encoded = gzipSync(decoded);
	const input = Readable.from([encoded.subarray(0, 23), encoded.subarray(23)]);
	const fixture = replay(async () => response(input, "application/octet-stream", 200, { "content-encoding": "gzip" }));
	const page = await fetchPinnedPage(new URL(origin), new AbortController().signal, fixture.transport);
	assert.equal(page.bytes.length, MAX_BODY_BYTES);
	assert.equal(page.truncated, true);
});

test("Markdown cleanup resolves relative links in the README directory and leaves indented code alone", () => {
	const base = "https://github.com/owner/repo/blob/HEAD/docs/";
	assert.equal(cleanMarkdown("See [guide](guide.md) and [site](https://example.com).", base),
		"See [guide](https://github.com/owner/repo/blob/HEAD/docs/guide.md) and [site](https://example.com).");
	const code = "Example:\n\n    [raw](javascript:alert(1)) <p></p>\n";
	assert.equal(cleanMarkdown(code, base), code);
});

test("Links in a redirected page resolve against the page that answered", async () => {
	const fixture = replay(async (url) => url.pathname === "/old.md"
		? response("", "text/plain", 302, { location: "/docs/guide.md" })
		: response("Read [next](next.md).", "text/markdown"));
	const start = new URL("https://fixture.example/old.md");
	const page = await fetchPinnedPage(start, new AbortController().signal, fixture.transport);
	const document = await documentFromPage(page, start, new AbortController().signal);
	assert.equal(document.text, "Read [next](https://fixture.example/docs/next.md).");
});

test("Markdown cleanup stays fast on deeply nested empty tags", () => {
	const nested = "<div>".repeat(20_000) + "</div>".repeat(20_000);
	const started = performance.now();
	cleanMarkdown(`Intro [a](https://example.com)\n\n${nested}\n\nEnd`);
	assert.ok(performance.now() - started < 2_000, "cleanup must not scale with nesting depth");
});
