import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { ModelRegistry, ModelRuntime, getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CREDENTIAL_ENV_ALIASES } from "../../../pi-web-search/src/env.ts";
import { approvedInput, checkPath, claimOutput, type Provenance } from "./provenance.ts";
import { Replay, retrieve, scrub } from "./replay.ts";
import { competitorPin, competitorTools, configure, configureContext7, makeSession, setup, taskReader } from "./extension.ts";
import { context7Libraries, readContext7Labels, scoreContext7, type Context7Label } from "./context7.ts";
import { readablePage } from "./read.ts";
import { failureCause, textContent, trial, trialFingerprint, type Task } from "./tasks.ts";

const benchmark = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const research = join(benchmark, "research");
const [mode, ...args] = process.argv.slice(2);
const { values: flags } = parseArgs({ args, options: {
	help: { type: "boolean" }, live: { type: "boolean" }, draft: { type: "boolean" }, inputs: { type: "string" },
	output: { type: "string" }, version: { type: "string" }, extension: { type: "string" }, competitor: { type: "string" },
	only: { type: "string" }, model: { type: "string", multiple: true },
	cassette: { type: "string" }, revision: { type: "string" }, catalog: { type: "string" },
} });
const provenance: Provenance = flags.draft ? "draft" : "final";
if (flags.help) {
	console.log(`npm run research:${mode} -- [--inputs=<dir>] [--draft] [--version=<lane>] [--output=<dir>]
 [--extension=<package-dir>] [--competitor=<pinned checkout>] [--revision=<lane source identity>]
 [--only=context|tasks|context7] [--model=<provider>/<model>] [--cassette=<path>]
 [--catalog=<another Pi SDK dist/index.js>]
record, urls and context7 require --live. offline never makes network requests.`);
} else {
	try { await main(); }
	catch (error) {
		console.error(error instanceof Error ? scrub(error.message) : "Benchmark failed");
		process.exitCode = 1;
	}
}

async function main() {
	if (!["record", "offline", "urls", "context7"].includes(mode)) throw new Error("Unknown benchmark command");
	if ((mode === "offline") === Boolean(flags.live)) throw new Error("Use --live only with record, urls or context7");
	const version = flags.version ?? "0.5.0";
	if (!/^[\w.-]+$/u.test(version) || version === "." || version === "..") throw new Error("Invalid lane name");
	if (flags.only && !["context", "tasks", "context7"].includes(flags.only)) throw new Error("Use --only=context, --only=tasks or --only=context7");
	if (flags.only === "context7" && !["offline", "context7"].includes(mode)) throw new Error("Use --only=context7 with context7 or offline");
	const inputs = approvedInput(resolve(flags.inputs ?? join(research, flags.draft ? "inputs-draft" : "inputs")), provenance);
	const output = claimOutput(resolve(flags.output ?? join(research, flags.draft ? "draft-results" : "results")), provenance);
	const raw = checkPath(join(checkPath(join(output, "raw")), version));
	mkdirSync(raw, { recursive: true, mode: 0o700 });
	const state = checkPath(join(raw, "tables.json"));
	const previous = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : {};
	if (existsSync(state) && previous.provenance !== provenance) throw new Error("Benchmark tables have missing or different provenance.");
	const reportPath = checkPath(join(output, version + ".md"));
	const extension = resolve(flags.extension ?? join(benchmark, "../../pi-web-search"));
	const competitor = flags.competitor ? resolve(flags.competitor) : undefined;
	const option = flags.revision || execFileSync("git", ["rev-parse", "HEAD"], { cwd: extension, encoding: "utf8" }).trim();
	if (competitor && (execFileSync("git", ["rev-parse", "HEAD"], { cwd: competitor, encoding: "utf8" }).trim() !== competitorPin
		|| execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: competitor, encoding: "utf8" }).trim())) {
		throw new Error("The pi-web-access checkout must be clean at " + competitorPin);
	}
	const auth = getAgentDir();
	const env = { ...process.env };
	if (previous.revision && previous.revision !== option) throw new Error("Choose another lane or output directory for a different revision");
	const cassette = resolve(flags.cassette ?? join(output, "responses.json"));
	const replay = mode === "urls" ? undefined : new Replay(cassette, mode === "record" || mode === "context7", provenance);
	const root = mkdtempSync(join(tmpdir(), "pi-search-research-"));
	const restore = replay?.install(mode === "offline" ? "deny" : "model");
	try {
		process.env.HOME = root;
		process.env.USERPROFILE = root;
		process.env.PI_CODING_AGENT_DIR = root;
		process.env.PI_WEB_SEARCH_CONFIG = join(root, "web-search.json");
		process.env.NODE_TEST_CONTEXT = "benchmark";
		for (const alias of Object.values(CREDENTIAL_ENV_ALIASES).flat()) delete process.env[alias];
		writeFileSync(join(root, "auth.json"), "{}");
		const runtime = await ModelRuntime.create({ authPath: join(mode === "record" ? auth : root, "auth.json"),
			modelsPath: join(mode === "record" ? auth : root, "models.json"), modelsStorePath: join(root, "models-cache.json"), allowModelNetwork: false });
		const registry = new ModelRegistry(runtime);
		const catalog = mode === "record" && flags.catalog ? await loadCatalog(resolve(flags.catalog), auth, root) : undefined;
		const sections: Record<string, string> = {};
		let incomplete = false;
		if (mode === "urls") sections.urls = await urls(inputs, raw, root, extension, competitor);
		else if (mode === "context7" || flags.only === "context7") sections.context7 = await context7Ranking(inputs, raw, root, extension, replay!);
		else {
			if (flags.only !== "tasks") {
				sections.context = await contextCost(inputs, root, runtime, extension, competitor, replay!);
			}
			if (flags.only !== "context") {
				const tasks = readTasks(inputs);
				const competitors = competitor ? [false, true] : [false];
				const rows = [];
				for (const other of competitors) {
					configure(root, other);
					const location = other ? competitor! : extension;
					const names = other ? competitorTools : ["search"];
					const loaded = await setup(root, location, names);
					const reader = other ? undefined : await taskReader(extension);
					for (const tool of loaded.definitions.values()) {
						const execute = tool.execute;
						tool.execute = (id, args, signal, update, ctx) => retrieve(() => {
							if (reader) return reader.search(id, args, signal, update, ctx);
							return execute(id, args, signal, update, ctx);
						});
					}
					const models = flags.model ?? [];
					if (!models.length || new Set(models).size !== models.length || models.some((name) => !/^[\w.-]+\/.+/u.test(name))) {
						throw new Error("Choose pinned model IDs with --model=<provider>/<model>; repeat for each vendor");
					}
					const labelsPath = join(inputs, "completed.json");
					const labels = !flags.draft && existsSync(labelsPath) ? JSON.parse(readFileSync(approvedInput(labelsPath, provenance), "utf8")) as Record<string, boolean> : {};
					for (const name of models) {
						const lane = other ? "pi-web-access" : version;
						const dir = checkPath(join(raw, trialFingerprint([lane, name]).slice(0, 16)));
						mkdirSync(dir, { recursive: true, mode: 0o700 });
						const reports = [];
						for (const task of tasks) {
							replay!.errors.length = 0;
							replay!.misses.length = 0;
							const file = checkPath(join(dir, task.id + ".model.json"));
							const [provider, ...rest] = name.split("/");
							const model = (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).model
								: (catalog?.find(provider, rest.join("/")) ?? registry.find(provider, rest.join("/")))) as Model<Api> | undefined;
							if (!model || (mode === "record" && !existsSync(file) && !registry.hasConfiguredAuth(model))) {
								throw new Error("Pi model is missing or lacks auth: " + name);
							}
							if (mode === "offline" && !runtime.hasConfiguredAuth(model.provider)) {
								// Pi checks auth before starting a session even when its stream is replayed locally.
								await runtime.setRuntimeApiKey(model.provider, "offline-replay-placeholder");
							}
							const session = await makeSession(root, loaded, runtime, names, model);
							const declaration = session.agent.state.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
							const fingerprint = trialFingerprint({ revision: other ? competitorPin : option, provenance, version: VERSION,
								model: name, task, declaration, prompt: session.systemPrompt.replaceAll(root, "<root>") });
							const sessionId = session.sessionManager.getSessionId();
							let report;
							try { report = await trial(session, model, task, file, mode === "record", fingerprint, replay!); }
							finally { reader?.clear(sessionId); }
							const transcript = join(dir, task.id + ".json");
							writeJson(transcript, report);
							replay!.save();
							reports.push(report);
							if (report.failure) {
								incomplete = true;
								console.error(lane + " " + name + " " + task.id + ": " + report.failure);
								if (mode === "offline") throw new Error("Offline replay failed for task " + task.id);
							}
						}
						const first = reports.filter((row) => row.firstValid).length;
						const noCalls = reports.filter((row) => row.firstValid === undefined).length;
						const calls = reports.flatMap((row) => row.calls);
						const causes = calls.map((call) => failureCause(call.failure)).filter(Boolean);
						const completions = reports.map(({ task }) => labels[[lane, name, task].join("/")]);
						const judged = completions.every((label) => typeof label === "boolean");
						rows.push([lane + " / " + name, tasks.length,
							first + "/" + tasks.length + (noCalls ? " (" + noCalls + " no call)" : ""),
							median(reports.map((row) => row.attemptedToolCalls)),
							reports.filter((row) => row.reachedBudget).length + "/" + tasks.length,
							causes.filter((cause) => cause === "validation").length,
							causes.filter((cause) => cause === "provider").length,
							causes.filter((cause) => cause === "recording").length,
							reports.reduce((sum, row) => sum + row.attemptedToolCalls, 0), reports.reduce((sum, row) => sum + row.toolCalls, 0),
							median(reports.map((row) => row.totalTokens)), reports.reduce((sum, row) => sum + row.totalTokens, 0),
							judged ? completions.filter(Boolean).length + "/" + tasks.length : "Not judged",
							reports.filter((row) => row.failure).length, "[Transcripts](" + relative(output, dir) + ")"]);
					}
				}
				sections.tasks = table(["Lane / model", "Tasks (one run each)", "Valid first calls", "Median calls per task",
					"Hit 8-call cap", "Validation failures", "Provider/network failures", "Recording artifacts",
					"Attempted calls", "Executed calls", "Median total tokens", "Total tokens", "Completed",
					"Failed trials", "Raw", "Why it matters"],
					rows.map((row) => [...row, "Correct first calls and fewer turns reduce the time and tokens to reach an answer."]));
			}
		}
		const all = { ...previous, ...sections, revision: option, provenance };
		writeJson(state, all);
		const markdown = ["# Search benchmark " + version, "", flags.draft ? "**Draft owner inputs. Private evaluation only.**" : "",
			...(all.context ? ["## Context cost", "", all.context] : []),
			...(all.urls ? ["## URL reading", "", all.urls] : []),
			...(all.context7 ? ["## Context7 library ranking", "", all.context7] : []),
			...(all.tasks ? ["## Real tasks", "", all.tasks] : []), "",
			"Context cost counts o200k_base declaration tokens plus Pi's system-prompt delta and direct result text.",
			"Real tasks use the selected models' reported total tokens and replay URL retrieval through Jina where supported.",
			"Failures are grouped by recorded text: validation is an invalid model call, provider/network is retrieval or transport, and recording artifacts are replayed transport aborts such as Sourcegraph.",
			"Hit 8-call cap counts task runs that reached the benchmark call budget.",
			"A URL read requires a successful call, at least 500 characters of page text and no error or challenge page.",
			"URL-reading route percentages use all submitted URLs as the denominator.",
			"Context7 rank-1 uses the first distinct library; top-3 accepts any of the first three.", ""] .join("\n");
		writeFileSync(reportPath, markdown, { mode: 0o600 });
		console.log("Saved benchmark report to " + reportPath);
		if (incomplete) process.exitCode = 1;
	} finally {
		try { replay?.save(); }
		finally {
			restore?.();
			for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
				if (env[key] === undefined) delete process.env[key];
				else process.env[key] = env[key];
			}
			rmSync(root, { recursive: true, force: true });
		}
	}
}

function readTasks(inputs: string): Task[] {
	const seen = new Set<string>();
	return lines(join(inputs, "tasks.jsonl")).map((line, index) => {
		let item: { id?: string; prompt?: string; multiPart?: boolean };
		try { item = JSON.parse(line); }
		catch { throw new Error("Malformed owner task JSON on row " + (index + 1)); }
		if (!item || typeof item !== "object") throw new Error("Invalid owner task on row " + (index + 1));
		if (!item.id || !/^[\w-]+$/u.test(item.id) || seen.has(item.id) || typeof item.prompt !== "string" || !item.prompt.trim()) {
			throw new Error("Invalid owner task on row " + (index + 1));
		}
		seen.add(item.id);
		return { id: item.id, prompt: item.prompt, multiPart: item.multiPart };
	});
}

function lines(path: string): string[] {
	if (!existsSync(path)) throw new Error("Owner input missing: " + path);
	return readFileSync(approvedInput(path, provenance), "utf8").split(/\r?\n/u).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
}

function table(headers: string[], rows: (number | string)[][]) {
	const join = (cells: (number | string)[]) => "| " + cells.join(" | ") + " |";
	return [join(headers), join(headers.map(() => "---")), ...rows.map(join)].join("\n");
}

function median(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function writeJson(path: string, data: unknown) { writeFileSync(checkPath(path), JSON.stringify(data, null, 2) + "\n", { mode: 0o600 }); }

async function contextCost(inputs: string, root: string, runtime: ModelRuntime, extension: string, competitor: string | undefined, replay: Replay) {
	const dependency = "js-tiktoken";
	const { encodingForModel } = await import(dependency).catch((cause: unknown) => {
		throw new Error("Install the pinned context tokenizer with npm ci in benchmarks/pi-web-search", { cause });
	}) as { encodingForModel(model: "gpt-4o"): { encode(text: string): number[] } };
	const tokenizer = encodingForModel("gpt-4o");
	const count = (value: string) => tokenizer.encode(value).length;
	const empty = await makeSession(root, await setup(root, undefined, []), runtime, []);
	const basePrompt = count(empty.systemPrompt);
	empty.dispose();
	const queries = lines(join(inputs, "searches.txt")).map((line) => line.replace(/^(?:web|code)(?:\t|\\t|\s*:\s*)/iu, ""));
	if (!queries.length) throw new Error("No owner search inputs");
	const rows = [];
	for (const other of competitor ? [false, true] : [false]) {
		configure(root, other, true);
		const names = other ? competitorTools : ["search"];
		const loaded = await setup(root, other ? competitor : extension, names);
		const session = await makeSession(root, loaded, runtime, names);
		try {
			await session.bindExtensions({});
			const tools = session.agent.state.tools;
			const declaration = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
			const declarationTokens = count(JSON.stringify(declaration));
			const promptTokens = count(session.systemPrompt) - basePrompt;
			const contextTokens = declarationTokens + promptTokens;
			const active = tools.find(({ name }) => name === (other ? "web_search" : "search"));
			if (!active) throw new Error("Context target tool is not active");
			const totals = [];
			for (const [index, query] of queries.entries()) {
				const args = other ? { query, provider: "exa" } : { query };
				const result = await retrieve(() => active.execute("context-" + index, args, AbortSignal.timeout(30_000)));
				if (replay.misses.length) throw new Error("Context replay miss on query row " + (index + 1) + ": " + replay.misses.join("; "));
				if ((result as { isError?: boolean }).isError || !textContent(result)) throw new Error("No context result on query row " + (index + 1) +
					(replay.errors.length ? " (" + replay.errors.join("; ") + ")" : ""));
				totals.push(count(textContent(result)));
			}
			rows.push([other ? "pi-web-access (keyless Exa)" : "pi-web-search (keyless Exa)", queries.length,
				declarationTokens, promptTokens, contextTokens, median(totals), totals.reduce((a, b) => a + b, 0),
				"Smaller declarations and responses leave more model context for the answer."]);
		} finally { session.dispose(); }
	}
	return table(["Extension", "Queries", "Declaration tokens", "Prompt delta tokens", "Declaration + prompt tokens",
		"Median returned tokens", "Total returned tokens", "Why it matters"], rows);
}

async function urls(inputs: string, raw: string, root: string, extension: string, competitor?: string) {
	const targets = lines(join(inputs, "urls.txt")).map((line) => line.replace(/^[\w-]+(?:\t|\\t)(?=https?:\/\/)/iu, ""));
	if (!targets.length) throw new Error("No owner URL inputs");
	if (new Set(targets).size !== targets.length) throw new Error("Owner URL inputs contain duplicates");
	for (const [index, text] of targets.entries()) {
		let url: URL;
		try { url = new URL(text); } catch { throw new Error("Invalid URL on input row " + (index + 1)); }
		if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("URL row " + (index + 1) + " must be public HTTP(S)");
	}
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json"), allowModelNetwork: false });
	const rows = [];
	for (const other of competitor ? [false, true] : [false]) {
		const file = join(raw, other ? "pi-web-access-urls.json" : "pi-web-search-urls.json");
		configure(root, other);
		const names = other ? competitorTools : ["search"];
		const session = await makeSession(root, await setup(root, other ? competitor : extension, names), runtime, names);
		try {
			await session.bindExtensions({});
			const tool = session.agent.state.tools.find(({ name }) => name === (other ? "fetch_content" : "search"));
			if (!tool) throw new Error("URL target tool is not active");
			const results = [];
			for (const [index, url] of targets.entries()) {
				const input = other ? { urls: [url], mode: "readable" } : { urls: [url] };
				try {
					const result = await tool.execute("url-" + index, input, AbortSignal.timeout(30_000));
					const details = result.details as { searchResults?: { source?: string; citedText?: string; ref?: string }[]; error?: unknown } | undefined;
					const structured = (result as { structuredContent?: { urls?: { content?: string; error?: string; mimeType?: string }[] } }).structuredContent;
					const hit = details?.searchResults?.find((item) => item.citedText?.trim());
					const fetched = structured?.urls?.[0];
					const page = other ? fetched?.content ?? textContent(result) : hit?.citedText ?? "";
					const extracted = other || ["local", "github", "jina"].includes(hit?.source ?? "");
					const read = !details?.error && !(result as { isError?: boolean }).isError && extracted && readablePage(page);
					results.push({ url, read, source: hit?.source, text: scrub(page || textContent(result)) });
				} catch (error) {
					results.push({ url, read: false, source: undefined,
						text: scrub(error instanceof Error ? error.message : "URL reader error") });
				}
				writeJson(file, results);
			}
			const rate = (n: number, d = targets.length) => d ? n + "/" + d + " (" + Math.round(n / d * 100) + "%)" : "—";
			rows.push([other ? "pi-web-access" : "pi-web-search", targets.length, rate(results.filter(({ read }) => read).length),
				other ? "—" : rate(results.filter(({ read, source }) => read && (source === "local" || source === "github")).length),
				other ? "—" : rate(results.filter(({ read, source }) => read && source === "jina").length),
				"[Read results](" + relative(dirname(dirname(raw)), file) + ")", "Short, failed and challenge pages do not count as reads."]);
		} finally { session.dispose(); }
	}
	return table(["Extension", "URLs", "Read", "Local", "Jina", "Raw", "Why it matters"], rows);
}

async function context7Ranking(inputs: string, raw: string, root: string, extension: string, replay: Replay) {
	const labels = readContext7Labels(join(inputs, "context7-labels.json"), provenance);
	const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json"), allowModelNetwork: false });
	configureContext7(root);
	const session = await makeSession(root, await setup(root, extension, ["search"]), runtime, ["search"]);
	const file = join(raw, "pi-web-search-context7.json");
	try {
		await session.bindExtensions({});
		const tool = session.agent.state.tools.find(({ name }) => name === "search");
		if (!tool) throw new Error("Context7 target tool is not active");
		const results: (Context7Label & ReturnType<typeof scoreContext7> & { libraries: string[]; isError: boolean; text: string })[] = [];
		for (const [index, label] of labels.entries()) {
			replay.misses.length = 0;
			try {
				const result = await retrieve(() => tool.execute("context7-" + index,
					{ query: label.phrasing, scope: "code" }, AbortSignal.timeout(30_000)));
				const libraries = context7Libraries(result);
				results.push({ ...label, libraries, ...scoreContext7(libraries, label),
					isError: (result as { isError?: boolean }).isError === true, text: scrub(textContent(result)) });
			} catch (error) {
				results.push({ ...label, libraries: [], rank1: false, top3: false, isError: true,
					text: scrub(error instanceof Error ? error.message : "Context7 search error") });
			}
			if (replay.misses.length) throw new Error("Context7 replay miss on label row " + (index + 1) + ": " + replay.misses.join("; "));
			writeJson(file, results);
		}
		const rate = (n: number) => n + "/" + labels.length + " (" + Math.round(n / labels.length * 100) + "%)";
		return table(["Extension", "Count", "Rank-1", "Top-3", "Unlabeled", "Raw", "Why it matters"], [["pi-web-search (Context7)", labels.length,
			rate(results.filter(({ rank1 }) => rank1).length), rate(results.filter(({ top3 }) => top3).length),
			labels.filter(({ context7_id }) => context7_id === null).length,
			"[Context7 results](" + relative(dirname(dirname(raw)), file) + ")",
			"Rank-1 needs the best library first; top-3 accepts any of the first three. Unlabeled phrasings cannot match."]]);
	} finally { session.dispose(); }
}

async function loadCatalog(path: string, auth: string, root: string): Promise<Pick<ModelRegistry, "find">> {
	const sdk = await import(pathToFileURL(path).href) as {
		ModelRuntime: typeof ModelRuntime; ModelRegistry: typeof ModelRegistry;
	};
	const runtime = await sdk.ModelRuntime.create({ authPath: join(auth, "auth.json"), modelsPath: join(auth, "models.json"),
		modelsStorePath: join(root, "catalog-cache.json"), allowModelNetwork: false });
	return new sdk.ModelRegistry(runtime);
}
