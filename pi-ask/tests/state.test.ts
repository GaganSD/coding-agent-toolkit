import assert from "node:assert/strict";
import test from "node:test";
import { createInitialState } from "../src/state/create.ts";
import { runAskFlow } from "../src/ui/controller.ts";
import { fakePi, KEY, quietConfig, tick } from "./support/fake-pi.ts";

test("normalize defaults via initial state", () => {
	const state = createInitialState({
		questions: [
			{
				id: " goal ",
				prompt: " Goal? ",
				options: [{ value: " speed ", label: " Speed " }],
			},
		],
	});
	assert.equal(state.questions[0]?.id, "goal");
	assert.equal(state.questions[0]?.prompt, "Goal?");
	assert.equal(state.questions[0]?.type, "single");
	assert.equal(state.questions[0]?.options[0]?.value, "speed");
});

test("changing a multi-select back to single requires confirmation before clearing choices", async () => {
	quietConfig();
	const host = fakePi();
	const pending = runAskFlow(host.ctx, {
		questions: [{
			id: "stack",
			prompt: "Stack?",
			options: [{ value: "vue", label: "Vue" }, { value: "react", label: "React" }],
		}, { id: "why", prompt: "Anything else?", type: "text" }],
	});
	await tick();
	const form = host.forms[0]!;
	form.press("t", " ", KEY.down, " ");
	assert.match(form.render(), /\[x\].*Vue/);
	assert.match(form.render(), /\[x\].*React/);
	form.press("t");
	assert.match(form.render(), /clear selected options/);
	assert.match(form.render(), /\[x\].*Vue/);
	assert.match(form.render(), /\[x\].*React/);
	form.press("t");
	assert.match(form.render(), /changed from multi to single/);
	assert.doesNotMatch(form.render(), /\[x\]/);
	form.press("\t", "t", KEY.enter, KEY.enter);
	const result = await pending;
	assert.deepEqual(result.unanswered, ["stack"]);
	assert.equal(result.answers.why?.customText, "t");
});
