import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import { renderAskToolCall } from "../src/ask-tool-helpers.ts";
import { registerAskTool } from "../src/ask-tool.ts";
import type { TSchema } from "typebox";

const NON_INTERACTIVE_MESSAGE_RE =
	/Needs user input: ask_user requires interactive TUI mode\./;
const FIRST_QUESTION_RE = /1\. Goal: What should I optimize for\?/;
const SPEED_OPTION_RE = /- Speed \[speed\]/;
const CUSTOM_OPTION_RE = /- Type your own \[custom\]/;
const DUPLICATE_ID_RE =
	/questions\[1\]\.id: Question 2: duplicate question id "scope"/;
const PLAIN_THEME = {
	bold: (text: string) => text,
	fg: (_color: string, text: string) => text,
};

function renderCallText(params: unknown): string {
	return renderAskToolCall(params, PLAIN_THEME as never)
		.render(200)
		.join("\n")
		.trim();
}

function registerMockTool() {
	const tools: Record<string, unknown>[] = [];
	registerAskTool({
		appendEntry() {},
		registerTool(tool: unknown) {
			tools.push(tool as Record<string, unknown>);
		},
	} as never);
	return {
		tool: tools[0] as {
			description: string;
			execute: (...args: any[]) => Promise<any>;
			name: string;
			parameters: TSchema;
			prepareArguments: (args: unknown) => unknown;
			promptSnippet: string;
			promptGuidelines: string[];
			renderCall: (args: unknown, theme: any) => { text: string };
			renderResult: (
				result: any,
				options: unknown,
				theme: any
			) => { text: string };
		},
	};
}

test("ask tool returns pending questions in non-interactive mode", async () => {
	const { tool } = registerMockTool();
	const response = await tool.execute(
		"call-1",
		{
			questions: [
				{
					id: "goal",
					label: "Goal",
					prompt: "What should I optimize for?",
					options: [{ value: "speed", label: "Speed" }],
				},
			],
		},
		undefined,
		() => {},
		{ mode: "json" }
	);
	assert.match(response.content[0].text, NON_INTERACTIVE_MESSAGE_RE);
	assert.match(response.content[0].text, FIRST_QUESTION_RE);
	assert.match(response.content[0].text, SPEED_OPTION_RE);
	assert.match(response.content[0].text, CUSTOM_OPTION_RE);
	assert.equal(response.details.status, "unavailable");
	assert.deepEqual(response.details.unanswered, ["goal"]);
});

const CHOICE = {
	id: "scope",
	prompt: "Which scope?",
	options: [{ value: "small", label: "Small", description: "Least risk", recommended: true }],
};

test("the registered schema describes valid choices and requires model-supplied identifiers", () => {
	const { tool } = registerMockTool();
	const text = { id: "notes", prompt: "Anything else?", type: "text" };
	assert.ok(Value.Check(tool.parameters, { questions: [CHOICE, text] }));
	for (const question of [
		{ ...text, id: undefined },
		{ ...CHOICE, type: "grid" },
		{ ...CHOICE, options: [{ value: "small" }] },
		{ ...CHOICE, options: [{ label: "Small" }] },
		{ ...CHOICE, options: [{ ...CHOICE.options[0], description: 7 }] },
		{ ...CHOICE, options: [{ ...CHOICE.options[0], recommended: "yes" }] },
	]) {
		assert.equal(Value.Check(tool.parameters, { questions: [question] }), false, JSON.stringify(question));
	}
});

test("invalid payloads report structured issues without opening the form", async (t) => {
	const { tool } = registerMockTool();
	const cases = [
		["duplicate IDs", { questions: [CHOICE, CHOICE] }, "questions[1].id"],
		["missing option value", { questions: [{ ...CHOICE, options: [{ label: "Small" }] }] }, "questions[0].options[0].value"],
		["empty form", { questions: [] }, "questions"],
		["unsupported question type", { questions: [{ ...CHOICE, type: "grid" }] }, "questions[0].type"],
		["choice with no options", { questions: [{ ...CHOICE, options: [] }] }, "questions[0].options"],
		["text question with options", { questions: [{ ...CHOICE, type: "text" }] }, "questions[0].options"],
		["fallback not offered", { questions: [{ ...CHOICE, fallback: "large" }] }, "questions[0].fallback"],
		["fallback on text question", { questions: [{ id: "notes", prompt: "Anything else?", type: "text", fallback: "none" }] }, "questions[0].fallback"],
		...([0, -5, NaN, Infinity].map((timeoutSeconds) => [
			`invalid timeout: ${timeoutSeconds}`, { questions: [CHOICE], timeoutSeconds }, "timeoutSeconds",
		] as const)),
		["non-boolean background", { questions: [CHOICE], background: "yes" }, "background"],
	] as const;

	for (const [name, params, path] of cases) {
		await t.test(name, async () => {
			const response = await tool.execute("call-1", params, undefined, () => {}, {
				mode: "tui",
				ui: { custom: () => assert.fail("Invalid input must not open a form") },
			});
			assert.equal(response.details.status, "invalid");
			assert.equal(response.details.error.kind, "invalid_input");
			const issues = response.details.error.issues as Array<{ path: string }>;
			assert.ok(issues.some((issue) => issue.path === path), JSON.stringify(issues));
			if (path === "questions[1].id") assert.match(response.content[0].text, DUPLICATE_ID_RE);
		});
	}
});

test("prepareArguments hoists a flattened lone question into questions", () => {
	const { tool } = registerMockTool();
	const prepared = tool.prepareArguments({
		id: "goal",
		prompt: "What should I optimize for?",
		options: [{ value: "speed", label: "Speed" }],
	}) as { questions: Array<Record<string, unknown>>; prompt?: string };
	assert.equal(prepared.prompt, undefined);
	assert.equal(prepared.questions.length, 1);
	assert.equal(prepared.questions[0]?.id, "goal");
	assert.equal(prepared.questions[0]?.prompt, "What should I optimize for?");
	assert.equal(
		(prepared.questions[0]?.options as Array<{ value: string }>)[0]?.value,
		"speed"
	);
});

test("prepareArguments merges stray top-level fields into a lone question", () => {
	const { tool } = registerMockTool();
	const prepared = tool.prepareArguments({
		questions: [{ id: "goal" }],
		prompt: "Goal?",
		options: [{ value: "speed", label: "Speed" }],
	}) as { questions: Array<Record<string, unknown>>; prompt?: string };
	assert.equal(prepared.prompt, undefined);
	assert.equal(prepared.questions[0]?.id, "goal");
	assert.equal(prepared.questions[0]?.prompt, "Goal?");
	assert.ok(Array.isArray(prepared.questions[0]?.options));
});

test("prepareArguments leaves multi-question payloads and set values untouched", () => {
	const { tool } = registerMockTool();
	const input = {
		questions: [
			{ id: "a", prompt: "First?" },
			{ id: "b", prompt: "Second?" },
		],
		prompt: "Stray?",
	};
	const prepared = tool.prepareArguments(input) as typeof input;
	assert.deepEqual(prepared.questions, input.questions);

	const kept = tool.prepareArguments({
		questions: [{ id: "a", prompt: "First?", label: "Custom" }],
		label: "Stray",
	}) as { questions: Array<{ label: string }>; label: string };
	assert.equal(kept.questions[0]?.label, "Custom");
});

test("prepareArguments fills missing option labels from values", () => {
	const { tool } = registerMockTool();
	const prepared = tool.prepareArguments({
		questions: [
			{
				id: "goal",
				prompt: "Goal?",
				options: [{ value: "ship_it" }],
			},
		],
	}) as { questions: Array<{ options: Array<{ label: string }> }> };
	assert.equal(prepared.questions[0]?.options[0]?.label, "Ship it");
});

test("tool call header pluralizes questions and tags background and timeout", () => {
	assert.equal(
		renderCallText({ questions: [{ id: "q", prompt: "Q?" }] }),
		"ask_user 1 question (Q1)"
	);

	assert.equal(
		renderCallText({
			background: true,
			questions: [
				{ id: "a", prompt: "A?" },
				{ id: "b", prompt: "B?" },
			],
			timeoutSeconds: 45,
		}),
		"ask_user 2 questions (Q1, Q2) · background · 45s"
	);

	const untagged = renderCallText({
		background: false,
		questions: [{ id: "q", prompt: "Q?" }],
		timeoutSeconds: 0,
	});
	assert.equal(untagged, "ask_user 1 question (Q1)");
});
