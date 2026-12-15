import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { handleWebSearchCommand, WEB_SEARCH_COMMAND } from "./command.ts";
import { enableStoredCredentials } from "./env.ts";
import { evidenceOwner, evidenceStore } from "./evidence.ts";
import { clearRetrievalCache } from "./providers/reuse.ts";
import { SearchOutputSchema, type WebSearchDetails } from "./format.ts";
import { clearPdfSession, withPdfSession } from "./read/document.ts";
import { SearchSchema, search } from "./search.ts";
import { renderCall, renderResult, type TranscriptState } from "./ui/transcript.ts";

/** Fail closed on unsupported or malformed host versions. */
export function assertSupportedPiVersion(version: string): void {
	const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(version);
	if (!match || (Number(match[1]) === 0 &&
		(Number(match[2]) < 99 || (Number(match[2]) === 99 && Number(match[3]) === 0 && match[4])))) {
		throw new Error("pi-web-search requires Pi >=0.99.0.");
	}
}

export default function webSearchExtension(pi: ExtensionAPI) {
	assertSupportedPiVersion(VERSION);

	// Pi's auth.json is the one secret store. Enabling it here (not at import)
	// keeps a bare import of the tools, and the test suite, off the operator's
	// secrets; every read still goes to the current file.
	enableStoredCredentials();

	pi.on("session_start", async (event, ctx) => {
		if (event.reason !== "fork") {
			const { maybeShowWelcome } = await import("./welcome.ts");
			await maybeShowWelcome(ctx);
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const owner = evidenceOwner(ctx);
		if (owner) {
			evidenceStore.clear(owner);
			clearRetrievalCache(owner);
			clearPdfSession(owner);
		}
	});

	pi.registerTool<typeof SearchSchema, WebSearchDetails, TranscriptState>({
		name: "search",
		description: "Search public web/code, fetch URLs, or read stored evidence refs.",
		label: "Search",
		promptSnippet: "Public web/code search, URL reading, and local evidence continuation.",
		promptGuidelines: [
			"Supply one of `query`, `urls`, or `ref`; ref reads stay offline.",
			"Use code scope for public code (repo:, language:, library:); use local rg for workspace files.",
			"Thorough opts into multi-source retrieval; both implies thorough.",
		],
		parameters: SearchSchema,
		outputSchema: SearchOutputSchema,
		namespace: { name: "search", description: "Cited public web and code retrieval." },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		execute: (id, params, signal, onUpdate, ctx) => withPdfSession(params.urls === undefined ? undefined : evidenceOwner(ctx),
			() => search(id, params, signal, onUpdate, ctx)),
		renderCall,
		renderResult,
	});

	pi.registerCommand(WEB_SEARCH_COMMAND, {
		description: "Open search settings",
		handler: (args, ctx) => handleWebSearchCommand(args, ctx, pi),
	});
}

export { availableClassifiers } from "./ui/classifiers.ts";
