import assert from "node:assert/strict";
import test from "node:test";
import { getAskConfigStore } from "../src/config/store.ts";
import { runAskFlow } from "../src/ui/controller.ts";
import { ONE } from "./support/background.ts";
import { fakePi, KEY, quietConfig, tick } from "./support/fake-pi.ts";

async function openForm(enabled: boolean) {
	quietConfig();
	const store = getAskConfigStore();
	const config = await store.getConfig();
	store.setConfig({
		...config,
		behaviour: { ...config.behaviour, autoSubmitWhenAnsweredWithoutNotes: enabled },
	});
	const host = fakePi();
	const pending = runAskFlow(host.ctx, ONE("scope"));
	await tick();
	return { host, form: host.forms[0]!, pending };
}

test("auto-submit returns a fully answered form without a separate review confirmation", async () => {
	const { host, form, pending } = await openForm(true);
	form.press(KEY.enter);
	assert.ok(host.focusIs("editor"));
	const result = await pending;
	assert.equal(result.status, "submitted");
	assert.deepEqual(result.answers.scope?.values, ["yes"]);
});

test("disabled auto-submit and answers with notes both wait for review confirmation", async () => {
	for (const withNote of [false, true]) {
		const { host, form, pending } = await openForm(withNote);
		if (withNote) form.press("N", ..."why", KEY.enter);
		form.press(KEY.enter);
		assert.ok(host.focusIs("form"));
		assert.match(form.render(), /Review answers/);
		form.press(KEY.enter);
		const result = await pending;
		assert.equal(result.status, "submitted");
		if (withNote) assert.equal(result.answers.scope?.note, "why");
	}
});
