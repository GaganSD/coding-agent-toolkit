import assert from "node:assert/strict";
import test from "node:test";
import {
	type AskPanelEvent,
	type AskPanelState,
	EMPTY_PANEL,
	panelTakesFocusKey,
	panelView,
	reducePanel,
} from "../src/state/panel.ts";

function run(events: AskPanelEvent[], from: AskPanelState = EMPTY_PANEL) {
	return events.reduce(reducePanel, from);
}

const arrive = (queue: string[], focus = true): AskPanelEvent => ({
	type: "arrived",
	queue,
	focus,
});

test("a new request takes focus only when it opens the panel and is allowed to", () => {
	// The panel already shows a form: its focus is the user's, either way.
	const typing = run([arrive(["a"], false), arrive(["a", "b"], true)]);
	assert.equal(panelView(typing).focused, false);
	const answering = run([arrive(["a"], true), arrive(["a", "b"], false)]);
	assert.equal(panelView(answering).focused, true);
});

test("a blocking form owns the keyboard: the panel leaves and returns as it was", () => {
	const focused = run([arrive(["a"])]);
	const blocked = reducePanel(focused, { type: "foregroundOpened" });
	assert.deepEqual(panelView(blocked), { visible: false, focused: false });
	assert.equal(panelTakesFocusKey(blocked), false, "the focus key is not ours");
	// Requests that arrive meanwhile queue up behind the blocking form.
	const queued = reducePanel(blocked, arrive(["a", "b"]));
	assert.equal(panelView(queued).visible, false);

	const nested = run([{ type: "foregroundOpened" }, { type: "foregroundClosed" }], queued);
	assert.equal(panelView(nested).visible, false, "one blocking form is still open");
	const back = reducePanel(nested, { type: "foregroundClosed" });
	assert.deepEqual(panelView(back), { visible: true, formId: "a", focused: true });
});

test("host refocus restores the panel keyboard only while visible", () => {
	const blurred = run([arrive(["a"]), { type: "blurred" }]);
	assert.equal(panelView(blurred).focused, false);
	// A dialog over the panel closed and the host handed the keyboard back.
	assert.equal(panelView(reducePanel(blurred, { type: "refocused" })).focused, true);
	const hidden = run([{ type: "hide" }, { type: "refocused" }], blurred);
	assert.equal(panelView(hidden).focused, false, "an off-screen panel holds no focus");
});
