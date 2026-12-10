import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { evidenceStore } from "../src/evidence.ts";
import { search } from "../src/search.ts";
import { auditCitations, directText } from "./fixtures/offline/assertions.ts";
import { evidenceFor, Replay } from "./fixtures/offline/replay.ts";
import { reliability, safety } from "./fixtures/offline/suites.ts";

test("offline provider integration", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-web-search-replay-test-"));
	const config = join(root, "web-search.json");
	const previous = process.env.PI_WEB_SEARCH_CONFIG;
	process.env.PI_WEB_SEARCH_CONFIG = config;
	const replay = new Replay();
	const restore = replay.installGuard();
	const sessionId = "offline-replay-test";
	const context = { sessionManager: { getSessionId: () => sessionId } } as ExtensionContext;
	const run = (input: Parameters<typeof search>[1], signal?: AbortSignal) => search("replay", input, signal, undefined, context);
	try {
		await t.test("recovers provider failures when retryable and stops on timeout or cancellation", async () => {
			await reliability(replay, run, config);
		});
		await t.test("credentials in thrown transport errors do not reach tool output", async () => {
			await safety(replay, run, config);
		});
		await t.test("citations and paginated refs resolve to exact source evidence without egress", async () => {
			writeFileSync(config, JSON.stringify({ web: { provider: "exa", fallback: [] } }));
			const query = "exact citation";
			const evidence = evidenceFor("exact-citation", 0, "fact", "exa").map((item, index) => ({
				...item, text: `Source ${index + 1} evidence. `.repeat(360) + `End of source ${index + 1}.`,
			}));
			const fixtures = [{ transport: "exa" as const, evidence, query }];
			replay.use(fixtures);
			const result = await run({ query });
			replay.assertClean();
			assert.equal(result.isError, false);
			auditCitations(result, fixtures, query);
			const hit = result.details.searchResults?.[0];
			const source = evidence.find(({ url }) => url === hit?.url);
			assert.ok(hit?.ref && source);
			replay.use([]);
			let cursor: string | undefined;
			let offset = 0;
			let pages = 0;
			do {
				pages++;
				const page = await run({ ref: hit.ref, ...(cursor ? { cursor } : {}) });
				replay.assertClean();
				const cited = page.details.searchResults?.[0]?.citedText;
				assert.ok(cited && page.details.passage);
				assert.equal(page.details.passage.offset, offset);
				assert.equal(cited, source.text.slice(offset, offset + cited.length));
				assert.ok(directText(page).startsWith(cited));
				assert.equal(page.details.searchResults?.[0]?.ref, hit.ref);
				offset += cited.length;
				cursor = page.details.cursor;
			} while (cursor);
			assert.ok(pages > 1, "the long citation must exercise continuation");
			assert.equal(offset, source.text.length, "the cursor chain returns the complete passage");
			assert.equal(replay.attempts.length, 0);
		});
	} finally {
		restore();
		evidenceStore.clear(sessionId);
		if (previous === undefined) delete process.env.PI_WEB_SEARCH_CONFIG;
		else process.env.PI_WEB_SEARCH_CONFIG = previous;
		rmSync(root, { recursive: true, force: true });
	}
});
