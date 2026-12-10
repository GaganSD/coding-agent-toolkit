import assert from "node:assert/strict";
import test from "node:test";
import { formatDeliveredOutcome } from "../src/delivery.ts";
import {
	type AskDeliveryItem,
	planDelivery,
} from "../src/state/outbox.ts";
import type { AskResult } from "../src/types.ts";

const item = (
	outcomeId: string,
	overrides: Partial<AskDeliveryItem> = {}
): AskDeliveryItem => ({
	outcomeId,
	cancelled: false,
	inFlight: false,
	...overrides,
});

const actions = (...args: Parameters<typeof planDelivery>) =>
	planDelivery(...args).map((step) => step.action);

test("a cancellation never wakes: appended when idle, proposed at a boundary", () => {
	const cancelled = [item("a", { cancelled: true })];
	assert.deepEqual(actions(cancelled, { trigger: "now", idle: true }), ["append"]);
	assert.deepEqual(actions(cancelled, { trigger: "settled", idle: false }), ["append"]);
	assert.deepEqual(actions(cancelled, { trigger: "now", idle: false }), ["hold"]);
	assert.deepEqual(actions(cancelled, { trigger: "boundary", idle: false }), [
		"propose",
	]);
});

test("a settled run is idle whatever the host reports; after an abort nothing wakes", () => {
	assert.deepEqual(actions([item("a")], { trigger: "settled", idle: false }), ["wake"]);
	assert.deepEqual(
		actions([item("a"), item("b")], { trigger: "settled", idle: true, aborted: true }),
		["append", "append"]
	);
});

test("one wake per batch, in request order; the rest join at its first boundary", () => {
	const steps = planDelivery(
		[item("c", { cancelled: true }), item("a"), item("b"), item("d", { cancelled: true })],
		{ trigger: "now", idle: true }
	);
	assert.deepEqual(steps, [
		{ outcomeId: "c", action: "append" },
		{ outcomeId: "a", action: "wake" },
		{ outcomeId: "b", action: "hold" },
		{ outcomeId: "d", action: "hold" },
	]);
});

const RESULT: AskResult = {
	title: "Storage",
	status: "submitted",
	requestId: "ask-1",
	questions: [
		{ id: "db", label: "DB", prompt: "Which\n  database?", type: "single" },
		{ id: "extras", label: "Extras", prompt: "Extras?", type: "multi" },
		{ id: "why", label: "Why", prompt: "Why?", type: "text" },
		{ id: "skip", label: "Skip", prompt: "Anything else?", type: "text" },
	],
	answers: {
		db: { values: ["pg"], labels: ["Postgres"], note: "for now" },
		extras: {
			values: ["a", "b"],
			labels: ["Alpha", "Beta"],
			optionNotes: { b: "only\nin prod" },
			customText: "and gamma",
		},
		why: { values: [], labels: [], customText: "it is boring" },
	},
	unanswered: ["skip"],
};

test("a delivered answer names the request and every question by id and prompt", () => {
	assert.equal(
		formatDeliveredOutcome(RESULT),
		[
			"User answered your earlier ask_user form ask-1 (Storage):",
			'- db "Which database?": Postgres [pg]; note: for now',
			'- extras "Extras?": Alpha [a]; Beta [b] (note: only in prod); wrote "and gamma"',
			'- why "Why?": wrote "it is boring"',
			'- skip "Anything else?": (no answer)',
		].join("\n")
	);
});

test("a delivered cancellation lists what was asked and none of the draft", () => {
	const text = formatDeliveredOutcome({ ...RESULT, status: "cancelled", title: undefined });
	assert.equal(
		text,
		[
			"User cancelled your earlier ask_user form ask-1. Cancellation is not approval; keep risky actions blocked.",
			'- db "Which database?"',
			'- extras "Extras?"',
			'- why "Why?"',
			'- skip "Anything else?"',
		].join("\n")
	);
	assert.doesNotMatch(text, /Postgres|boring/);
});

test("a cancellation after expiry withdraws the timed-out fallback", () => {
	const cancelled = formatDeliveredOutcome(
		{ ...RESULT, status: "cancelled" },
		{ correction: true }
	);
	assert.match(cancelled, /^CORRECTION: the user cancelled/);
	assert.match(cancelled, /fallback you applied is withdrawn/);
});

test("zh correction refers to the localized unanswered marker", () => {
	const saved = process.env.PI_ASK_LOCALE;
	process.env.PI_ASK_LOCALE = "zh";
	try {
		const text = formatDeliveredOutcome(
			{ ...RESULT, status: "expired" },
			{ correction: true }
		);
		assert.match(text, /标为（无回答）的问题没有回答/);
		assert.match(text, /- skip "Anything else\?": （无回答）/);
	} finally {
		if (saved === undefined) delete process.env.PI_ASK_LOCALE;
		else process.env.PI_ASK_LOCALE = saved;
	}
});
