import assert from "node:assert/strict";
import test from "node:test";
import { runAskFlow } from "../src/ui/controller.ts";
import { ONE } from "./support/background.ts";
import { fakePi, KEY, quietConfig, tick } from "./support/fake-pi.ts";

test("a custom choice opens its editor and advances to the next unanswered text question", async () => {
	quietConfig();
	const host = fakePi();
	const pending = runAskFlow(host.ctx, {
		questions: [
			...ONE("first").questions,
			{ id: "detail", prompt: "More detail?", type: "text" },
		],
	});
	await tick();
	const form = host.forms[0]!;
	form.press(KEY.down, KEY.down);
	assert.match(form.render(), /Type answer\.\.\./);
	form.press(..."first answer", KEY.enter);
	assert.match(form.render(), /More detail\?/);
	assert.match(form.render(), /Type answer\.\.\./);

	form.press("\t", "\u001b[Z");
	assert.match(form.render(), /Type answer\.\.\./, "a previously unanswered editor reopens");
	form.press(..."second answer", KEY.enter, "\u001b[Z");
	assert.match(form.render(), /second answer/);
	assert.doesNotMatch(form.render(), /Type answer\.\.\./, "a settled answer renders as text");
	form.press("\t", KEY.enter);
	const result = await pending;
	assert.equal(result.answers.first?.customText, "first answer");
	assert.equal(result.answers.detail?.customText, "second answer");
});

test("closing a note keeps it on the question and reopening lets the user edit it", async () => {
	quietConfig();
	const host = fakePi();
	const pending = runAskFlow(host.ctx, ONE("scope"));
	await tick();
	const form = host.forms[0]!;
	form.press("N", ..."needs examples", KEY.escape);
	assert.match(form.render(), /Pick scope\?/);
	assert.match(form.render(), /needs examples/);
	form.press("N", ..." please", KEY.enter);
	assert.doesNotMatch(form.render(), /Review answers/);
	form.press("\t", KEY.enter);
	const result = await pending;
	assert.equal(result.answers.scope?.note, "needs examples please");
	assert.deepEqual(result.unanswered, ["scope"]);
});
