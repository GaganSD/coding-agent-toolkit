import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

export const competitorPin = "4427fb2044adcd176ced091dc82ff787f3b039ff";
export const competitorTools = ["web_search", "fetch_content", "get_search_content", "source_check"];

export function configure(root: string, competitor: boolean, contextOnly = false) {
	const file = join(root, "web-search.json");
	const config = competitor
		? { provider: "exa", searchProvider: "exa", toolActivation: "eager", toolExposure: "direct", tools: competitorTools }
		: { classifier: { enabled: false }, research: { enabled: true }, ...(contextOnly ? { web: { provider: "exa", fallback: [] } } : {}) };
	writeFileSync(file, JSON.stringify(config));
}

export function configureContext7(root: string) {
	const file = join(root, "web-search.json");
	writeFileSync(file, JSON.stringify({ classifier: { enabled: false }, research: { enabled: true },
		code: { provider: "context7", fallback: [] } }));
}

export async function setup(root: string, extension: string | undefined, names: string[]) {
	const settings = SettingsManager.inMemory({ defaultTools: names,
		compaction: { enabled: false }, retry: { enabled: false } });
	const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, disabledBuiltinExtensions: ["mcp"],
		additionalExtensionPaths: extension ? [extension] : [] });
	await loader.reload();
	if (loader.getExtensions().errors.length) throw new Error("Pi could not load the benchmark extension: " + JSON.stringify(loader.getExtensions().errors));
	const definitions = new Map(loader.getExtensions().extensions.flatMap((item) => [...item.tools.values()])
		.map(({ definition }) => [definition.name, definition]));
	for (const name of names) if (!definitions.has(name)) throw new Error("Tool missing from benchmark extension: " + name);
	return { settings, loader, definitions };
}

export async function makeSession(root: string, setupResult: Awaited<ReturnType<typeof setup>>,
	runtime: ModelRuntime, names: string[], model?: Model<Api>) {
	const { session } = await createAgentSession({ model, cwd: root, agentDir: root, settingsManager: setupResult.settings, modelRuntime: runtime,
		resourceLoader: setupResult.loader, sessionManager: SessionManager.inMemory(root), tools: names, thinkingLevel: "off" });
	session.agent.toolExecution = "sequential";
	return session;
}

export async function taskReader(extension: string) {
	const { version } = JSON.parse(readFileSync(join(extension, "package.json"), "utf8"));
	const root = join(extension, "src");
	if (!version || !existsSync(join(root, "read/index.ts"))) return undefined;
	const { search } = await import(pathToFileURL(join(root, "search.ts")).href);
	const { evidenceStore } = await import(pathToFileURL(join(root, "evidence.ts")).href);
	const { jinaFetch } = await import(pathToFileURL(join(root, "providers/jina.ts")).href);
	// Run every task call through this one module instance. The extension loader
	// has its own copy, so mixing the two would split the in-memory evidence store
	// between URL reads (this reader) and ref reads (the loaded extension).
	return {
		search: (id: string, args: unknown, signal: AbortSignal | undefined, update: unknown, context: unknown) =>
			search(id, args, signal, update, context, { readUrls: jinaFetch }),
		clear: (owner: string | undefined) => { if (owner) evidenceStore.clear(owner); },
	};
}
