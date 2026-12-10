import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_ASK_CONFIG, normalizeAskConfig } from "../src/config/defaults.ts";
import {
	DEFAULT_ASK_KEYMAPS,
	renderFooterKeymaps,
} from "../src/constants/keymaps.ts";
import { renderResultText } from "../src/result.ts";
import { createInitialState } from "../src/state/create.ts";
import {
	applyDraftSnapshot,
	toDraftSnapshot,
} from "../src/state/draft.ts";
import { toAskResult } from "../src/state/result.ts";
import {
	cancelWithComment,
	confirmCurrentSelection,
	enterQuestionNoteMode,
	saveNote,
	skipCurrentQuestion,
} from "../src/state/transitions.ts";
import { getInputCommand } from "../src/ui/input.ts";

const choice = (id: string) => ({
	id,
	label: id.toUpperCase(),
	prompt: `Pick ${id}?`,
	options: [
		{ value: "yes", label: "Yes" },
		{ value: "no", label: "No" },
	],
});
const PARAMS = {
	questions: [choice("a"), choice("b"), choice("c")],
};
const fresh = () => createInitialState(PARAMS);

test("skipping drops the answer and notes, moves on, and lists ids in question order", () => {
	let state = confirmCurrentSelection(fresh()); // a: Yes, now on b
	state = saveNote(enterQuestionNoteMode({ ...state, activeTabIndex: 0 }, "a"), "careful");
	assert.ok(state.answers.a?.note);
	state = { ...state, activeTabIndex: 0, view: { kind: "navigate" } };

	state = skipCurrentQuestion(state);
	assert.equal(state.answers.a, undefined, "answer and note are gone");
	assert.deepEqual(state.skipped, ["a"]);
	assert.equal(state.activeTabIndex, 1);
	assert.equal(state.completed, false, "the form stays open");

	// Skip c first, then b: the result still lists them in question order.
	state = skipCurrentQuestion({ ...state, activeTabIndex: 2 });
	state = skipCurrentQuestion({ ...state, activeTabIndex: 1 });
	assert.deepEqual(state.skipped, ["a", "b", "c"]);
});

test("answering a skipped question takes the skip back", () => {
	let state = skipCurrentQuestion(fresh());
	assert.deepEqual(state.skipped, ["a"]);
	state = confirmCurrentSelection({ ...state, activeTabIndex: 0, view: { kind: "navigate" } });
	assert.deepEqual(state.skipped, []);
	assert.equal(toAskResult(state).skipped, undefined);
});

test("the compact result distinguishes a skip from no answer", () => {
	const result = toAskResult(skipCurrentQuestion(fresh()));
	const rendered = renderResultText(result);
	assert.match(rendered, /⊘ A: \(skipped by the user\)/);
	assert.match(rendered, /B: \(no answer\)/);
});

test("a skip survives the journal draft", () => {
	const state = skipCurrentQuestion(fresh());
	const draft = toDraftSnapshot(state);
	assert.deepEqual(draft.skipped, ["a"]);
	const restored = applyDraftSnapshot(fresh(), draft);
	assert.deepEqual(restored.skipped, ["a"]);
	assert.deepEqual(
		applyDraftSnapshot(fresh(), { ...draft, skipped: ["zzz"] }).skipped,
		undefined
	);
});

// --- Cancel with a comment -------------------------------------------------

const onReview = () => ({ ...fresh(), activeTabIndex: 3, view: { kind: "submit" as const } });

test("the compact result displays the cancellation reason", () => {
	const result = toAskResult(cancelWithComment(onReview(), "not now, wrong repo"));
	assert.match(renderResultText(result), /^Cancelled: not now, wrong repo/);
});

test("a comment is kept short", () => {
	const state = cancelWithComment(onReview(), "x".repeat(2000));
	assert.equal(toAskResult(state).comment, "x".repeat(500));
});

test("a comment never rides on a submitted result", () => {
	const state = { ...fresh(), cancelComment: "stale" };
	assert.equal(toAskResult(state).comment, undefined);
});

// --- Keys ------------------------------------------------------------------

test("skip fires on a question and comment on the review tab, never in an editor", () => {
	const nav = getInputCommand(fresh(), DEFAULT_ASK_CONFIG, "s");
	assert.deepEqual(nav, { kind: "skipQuestion" });
	assert.deepEqual(getInputCommand(fresh(), DEFAULT_ASK_CONFIG, "c"), { kind: "ignore" });
	assert.deepEqual(getInputCommand(onReview(), DEFAULT_ASK_CONFIG, "s"), { kind: "ignore" });
	assert.deepEqual(getInputCommand(onReview(), DEFAULT_ASK_CONFIG, "c"), {
		kind: "cancelWithComment",
	});

	// A text editor (custom answer, note, comment) receives the letters.
	const editing = {
		...fresh(),
		view: { kind: "input" as const, questionId: "a" },
	};
	for (const view of [
		editing.view,
		{ kind: "note" as const, questionId: "a" },
		{ kind: "comment" as const },
	]) {
		for (const key of ["s", "c"]) {
			assert.deepEqual(
				getInputCommand({ ...editing, view }, DEFAULT_ASK_CONFIG, key, "text"),
				{ kind: "delegateToEditor" }
			);
			assert.deepEqual(
				getInputCommand({ ...editing, view }, DEFAULT_ASK_CONFIG, key, ""),
				{ kind: "delegateToEditor" }
			);
		}
	}
});

test("the keys are configurable, old configs gain them, and a bound key is not stolen", () => {
	const old = structuredClone(DEFAULT_ASK_KEYMAPS) as any;
	delete old.main.skip;
	delete old.main.cancelComment;
	old.main.optionNote = ["s"];
	const config = normalizeAskConfig({ keymaps: old });
	assert.deepEqual(config.keymaps.main.skip, [], "left unbound, not stolen");
	assert.deepEqual(config.keymaps.main.cancelComment, ["c"]);

	const custom = structuredClone(DEFAULT_ASK_KEYMAPS);
	custom.main.skip = ["ctrl+k"];
	assert.deepEqual(
		getInputCommand(fresh(), { ...DEFAULT_ASK_CONFIG, keymaps: normalizeAskConfig({ keymaps: custom }).keymaps }, "\u000b"),
		{ kind: "skipQuestion" }
	);
});

test("footer hints offer skip on questions and the comment on the review tab", () => {
	assert.match(renderFooterKeymaps(DEFAULT_ASK_CONFIG, "default"), /S skip/);
	assert.match(renderFooterKeymaps(DEFAULT_ASK_CONFIG, "multi"), /S skip/);
	assert.match(renderFooterKeymaps(DEFAULT_ASK_CONFIG, "submit"), /C cancel with comment/);
	assert.match(renderFooterKeymaps(DEFAULT_ASK_CONFIG, "comment"), /Enter cancel with comment · Esc back/);
	assert.doesNotMatch(renderFooterKeymaps(DEFAULT_ASK_CONFIG, "input"), /skip/);
});
