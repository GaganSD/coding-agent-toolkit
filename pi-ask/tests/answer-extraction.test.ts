import assert from "node:assert/strict";
import test from "node:test";
import { extractAskParams, selectExtractionModel } from "../src/answer-extraction.ts";

function model(provider: string, id: string) {
	return { provider, id } as never;
}

test("selectExtractionModel uses first configured model with auth", async () => {
	const first = model("missing", "a");
	const second = model("ok", "b");
	const result = await selectExtractionModel(
		{
			model: model("fallback", "c"),
			scopedModels: [],
			modelRegistry: {
				find(provider: string, _id: string) {
					if (provider === "missing") {
						return first;
					}
					if (provider === "ok") {
						return second;
					}
				},
				getApiKeyAndHeaders(candidate: { provider: string }) {
					if (candidate.provider === "ok") {
						return Promise.resolve({ ok: true, apiKey: "key" });
					}
					return Promise.resolve({ ok: false, error: "no" });
				},
			},
		} as never,
		[
			{ provider: "missing", id: "a" },
			{ provider: "ok", id: "b" },
		]
	);

	assert.deepEqual(result, {
		model: second,
		usedFallback: false,
	});
});

test("selectExtractionModel respects the current session model scope", async () => {
	const configured = model("configured", "a");
	const fallback = model("fallback", "b");
	const result = await selectExtractionModel(
		{
			model: fallback,
			scopedModels: [{ model: fallback }],
			modelRegistry: {
				find() {
					return configured;
				},
				getApiKeyAndHeaders() {
					return Promise.resolve({ ok: true, apiKey: "key" });
				},
			},
		} as never,
		[{ provider: "configured", id: "a" }]
	);

	assert.deepEqual(result, { model: fallback, usedFallback: true });
});

test("selectExtractionModel rejects a fallback outside the current session scope", async () => {
	const fallback = model("fallback", "a");
	const result = await selectExtractionModel(
		{
			model: fallback,
			scopedModels: [{ model: model("allowed", "b") }],
			modelRegistry: {
				find() {
					return;
				},
			},
		} as never,
		[]
	);

	assert.deepEqual(result, {
		error: "No available extraction model in the current session model scope.",
	});
});

type Complete = Parameters<typeof extractAskParams>[0]["complete"];
type Content = Awaited<ReturnType<Complete>>["content"];

type ToolCall = Extract<Content[number], { type: "toolCall" }>;
const call = (questions: ToolCall["arguments"][string], id = "call-1"): ToolCall => ({
	type: "toolCall",
	id,
	name: "ask_user",
	arguments: { questions },
});
const textQuestion = { id: "dir", prompt: "Which directory?", type: "text" };

function extract(...replies: Content[]) {
	const contexts: Parameters<Complete>[1][] = [];
	const result = extractAskParams({
		assistantText: "Which directory?",
		previousUserText: "Keep the project layout flat.",
		model: model("local", "scripted"),
		complete: async (_model, context) => {
			const content = replies[contexts.length];
			contexts.push(context);
			assert.ok(content, "unexpected additional completion");
			return { content, stopReason: "stop" } as Awaited<ReturnType<Complete>>;
		},
		retries: replies.length - 1,
		timeoutMs: 1000,
	});
	return { result, contexts };
}

test("extraction uses the tool call over conflicting valid text and preserves every offered choice", async () => {
	const optionValues = ["a", "b", "c", "d", "e"];
	const choice = {
		id: "target",
		prompt: "Which target?",
		options: optionValues.map((value) => ({ value, label: value.toUpperCase() })),
	};
	const { result, contexts } = extract([{
		type: "text",
		text: JSON.stringify({ questions: [textQuestion] }),
	}, call([choice])]);
	const params = await result;
	assert.deepEqual(params.questions, [choice]);
	assert.ok(contexts[0]?.tools?.some(({ name }) => name === "ask_user"));
	const prompt = JSON.stringify(contexts[0]?.messages);
	assert.match(prompt, /Keep the project layout flat/);
	assert.match(prompt, /Which directory/);
});

test("extraction retries generic prompts and invented recommendations with field-specific feedback", async (t) => {
	for (const [question, feedback] of [
		[{ ...textQuestion, prompt: "How can I help you today?" }, "questions[0].prompt"],
		[{
			id: "scope",
			prompt: "What scope?",
			options: [{ value: "small", label: "Small", recommended: true }],
		}, "questions[0].options[0].recommended"],
	] as const) {
		await t.test(feedback, async () => {
			const { result, contexts } = extract([call([question])], [call([textQuestion])]);
			assert.deepEqual((await result).questions, [textQuestion]);
			assert.equal(contexts.length, 2);
			assert.ok(JSON.stringify(contexts[1]?.messages).includes(feedback));
		});
	}
});

test("extraction rejects an ambiguous completion with multiple tool calls", async () => {
	const { result } = extract([call([textQuestion]), call([textQuestion], "call-2")]);
	await assert.rejects(result, /did not return a valid ask_user tool call/);
});

test("fenced JSON is a fallback for a text question with no options", async () => {
	const { result } = extract([{
		type: "text",
		text: "\x60\x60\x60json\n" + JSON.stringify({ questions: [textQuestion] }) + "\n\x60\x60\x60",
	}]);
	assert.deepEqual((await result).questions, [textQuestion]);
});
