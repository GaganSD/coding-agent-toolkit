import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applyConfig } from "../src/providers/config.ts";
import { classifyEvidence } from "../src/classifier/api.ts";

type Registry = ExtensionContext["modelRegistry"];
const typesafe = { provider: "typesafe", id: "jev-latest" };
const vercel = { provider: "vercel-ai-gateway", id: "typesafe-ai/jev" };
const openrouter = { provider: "openrouter", id: "~typesafe/jev-latest" };
const alternateProvider = { provider: "openrouter", id: "jev-latest" };
const alternateModel = { provider: "typesafe", id: "jev-preview" };
function registry(models: { provider: string; id: string }[], classify?: (args: unknown) => Promise<unknown>): Registry {
	return {
		findOfType: (_type: string, provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
		getAvailableOfType: async (_type: string, provider?: string) =>
			provider ? models.filter((model) => model.provider === provider) : models,
		classify: async (_model: unknown, args: unknown) => classify?.(args),
	} as unknown as Registry;
}
const questions = {
	answer: { type: "bool" as const, instructions: "Is the answer present?", criteria: { true: "Yes", false: "No" } },
	risk: { type: "choice" as const, instructions: "What risk?", criteria: { safe: "Safe", phishing: "Phishing" } },
};
const state = { query: "query", candidates: [{ index: 0, title: "A", url: "https://a.example", excerpt: "A" }] };

test("an unavailable pin never runs an alternative classifier", async (t) => {
	const modelRegistry = {
		...registry([typesafe, openrouter, alternateProvider, alternateModel]),
		getAvailableOfType: async () => [openrouter, alternateProvider, alternateModel],
	} as unknown as Registry;
	const classify = t.mock.method(modelRegistry, "classify");
	for (const [provider, model] of [[vercel.provider, vercel.id], [openrouter.provider, "unknown"], [typesafe.provider, typesafe.id]]) {
		await assert.rejects(classifyEvidence(state, questions, { modelRegistry, provider, model }), /no available classifier/);
	}
	assert.equal(classify.mock.callCount(), 0);
});

test("Jev is the default but explicit pins remain exact", () => {
	const enabled = applyConfig("/unused", { classifier: { enabled: true } });
	assert.equal(enabled.classifier.enabled, true);
	assert.equal(enabled.classifier.provider, "vercel-ai-gateway");
	assert.equal(enabled.classifier.model, "typesafe-ai/jev");
	assert.deepEqual(enabled.notices, []);
	const pinned = applyConfig("/unused", { classifier: { enabled: true, provider: "llama.cpp", model: "qwen" } });
	assert.equal(pinned.classifier.provider, "llama.cpp");
	assert.equal(pinned.classifier.model, "qwen");
	assert.deepEqual(pinned.notices, []);
});

test("Pi receives both questions in one call to the exact pinned provider and model", async (t) => {
	const modelRegistry = registry([alternateProvider, alternateModel, typesafe], async (args) => {
		const ctx = args as { questions: Record<string, { type: string }>; state: typeof state };
		assert.equal(ctx.questions.answer.type, "bool");
		assert.equal(ctx.questions.risk.type, "choice");
		assert.deepEqual(ctx.state, state);
		return { stopReason: "stop", answers: {
			answer: { type: "bool", probability: 0.8 },
			risk: { type: "choice", choice: "safe", probabilities: { safe: 0.9 }, confidence: 0.9 },
		} };
	});
	const classify = t.mock.method(modelRegistry, "classify");
	const response = await classifyEvidence(state, questions, {
		modelRegistry, provider: "typesafe", model: "jev-latest",
	});
	assert.equal(classify.mock.callCount(), 1);
	assert.deepEqual(classify.mock.calls[0].arguments[0], typesafe);
	assert.deepEqual(response.answers.answer, { type: "bool", probability: 0.8 });
	assert.equal(response.answers.risk.type, "choice");
});

test("missing pin fails before catalog work", async () => {
	let calls = 0;
	const modelRegistry = {
		...registry([typesafe]),
		findOfType: () => { calls++; return typesafe; },
		getAvailableOfType: async () => { calls++; return [typesafe]; },
		classify: async () => { calls++; throw new Error("must not classify"); },
	} as unknown as Registry;
	for (const pin of [{}, { provider: "", model: "jev-latest" }]) {
		await assert.rejects(classifyEvidence(state, questions, { modelRegistry, ...pin }), /pin classifier.provider/);
	}
	assert.equal(calls, 0);
});

test("missing or malformed classifier answers never become a policy verdict", async () => {
	for (const answers of [
		{},
		{ answer: { type: "bool", probability: Number.NaN }, risk: { type: "choice", choice: "safe", probabilities: { safe: 1 }, confidence: 1 } },
		{ answer: { type: "bool", probability: 5 }, risk: { type: "choice", choice: "safe", probabilities: { safe: 1 }, confidence: 1 } },
		{ answer: { type: "bool", probability: 0.8 }, risk: { type: "choice", choice: "phishing", probabilities: { phishing: Infinity }, confidence: 1 } },
	]) {
		const modelRegistry = registry([typesafe], async () => ({ stopReason: "stop", answers }));
		await assert.rejects(classifyEvidence(state, questions, {
			modelRegistry, provider: "typesafe", model: "jev-latest",
		}), /malformed answers/);
	}
});

test("pre-aborted judging never starts catalog or classifier work", async () => {
	const controller = new AbortController();
	controller.abort(new Error("cancelled before judging"));
	let calls = 0;
	const modelRegistry = {
		...registry([typesafe]),
		findOfType: () => { calls++; return typesafe; },
		getAvailableOfType: async () => { calls++; return [typesafe]; },
		classify: async () => { calls++; throw new Error("must not classify"); },
	} as unknown as Registry;
	await assert.rejects(classifyEvidence(state, questions, {
		modelRegistry, provider: "typesafe", model: "jev-latest", signal: controller.signal,
	}), /cancelled before judging/);
	assert.equal(calls, 0);
});

test("synchronous cancellation during catalog lookup observes its late rejection", async () => {
	const controller = new AbortController();
	let classifyCalls = 0;
	const failures: unknown[] = [];
	const onUnhandled = (failure: unknown) => failures.push(failure);
	process.on("unhandledRejection", onUnhandled);
	try {
		const modelRegistry = {
			...registry([typesafe]),
			getAvailableOfType: () => {
				controller.abort(new Error("cancelled during availability"));
				return Promise.reject(new Error("late availability rejection"));
			},
			classify: () => { classifyCalls++; throw new Error("must not classify"); },
		} as unknown as Registry;
		await assert.rejects(classifyEvidence(state, questions, {
			modelRegistry, provider: "typesafe", model: "jev-latest", signal: controller.signal,
		}), /cancelled during availability/);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(classifyCalls, 0);
		assert.deepEqual(failures, []);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("late catalog resolution after deadline cannot launch a classifier", async () => {
	let resolveAvailability!: (value: typeof typesafe[]) => void;
	const available = new Promise<typeof typesafe[]>((resolve) => { resolveAvailability = resolve; });
	let classifyCalls = 0;
	const modelRegistry = {
		...registry([typesafe]),
		getAvailableOfType: () => available,
		classify: () => { classifyCalls++; throw new Error("must not classify"); },
	} as unknown as Registry;
	await assert.rejects(classifyEvidence(state, questions, {
		modelRegistry, provider: "typesafe", model: "jev-latest", timeoutMs: 25,
	}), /deadline/);
	resolveAvailability([typesafe]);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(classifyCalls, 0);
});

test("uncooperative native classifier is bounded, and caller abort is observed", async () => {
	const modelRegistry = registry([typesafe], async () => new Promise(() => {}));
	const started = Date.now();
	await assert.rejects(classifyEvidence(state, questions, {
		modelRegistry, provider: "typesafe", model: "jev-latest", timeoutMs: 25,
	}), /deadline/);
	assert.ok(Date.now() - started < 1000);
	const controller = new AbortController();
	let markStarted!: () => void;
	const startedClassifying = new Promise<void>((resolve) => { markStarted = resolve; });
	const pending = classifyEvidence(state, questions, {
		modelRegistry: registry([typesafe], () => { markStarted(); return new Promise(() => {}); }),
		provider: "typesafe", model: "jev-latest", signal: controller.signal, timeoutMs: 1000,
	});
	await Promise.race([startedClassifying, pending]);
	controller.abort(new Error("user cancelled"));
	await assert.rejects(pending, /user cancelled/);
});
