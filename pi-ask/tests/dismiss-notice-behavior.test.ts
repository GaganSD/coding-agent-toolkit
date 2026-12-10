import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_ASK_CONFIG } from "../src/config/defaults.ts";
import { getAskConfigStore } from "../src/config/store.ts";
import { runAskFlow } from "../src/ui/controller.ts";
import { PARAMS } from "./support/background.ts";
import { fakePi, KEY, quietConfig, tick } from "./support/fake-pi.ts";

const DISCARD = /Press Esc again to discard and close/;

test("dismissing a dirty form warns, preserves answers, and resets confirmation on navigation", async () => {
	quietConfig();
	const host = fakePi();
	const pending = runAskFlow(host.ctx, PARAMS);
	await tick();
	const form = host.forms[0]!;
	form.press(KEY.enter, KEY.escape);
	assert.match(form.render(), DISCARD);

	form.press("\t");
	assert.doesNotMatch(form.render(), DISCARD);
	assert.match(form.render(), /Postgres/);
	form.press(KEY.escape);
	assert.match(form.render(), DISCARD, "navigation invalidates the first dismissal");
	assert.ok(host.focusIs("form"));
	form.press(KEY.escape);
	assert.equal((await pending).status, "cancelled");
});

test("Ctrl+C protects unsubmitted editor text before discarding", async () => {
	quietConfig();
	const host = fakePi();
	const pending = runAskFlow(host.ctx, {
		questions: [{ id: "why", prompt: "Anything else?", type: "text" }],
	});
	await tick();
	const form = host.forms[0]!;
	form.press(..."draft", KEY.ctrlC);
	assert.match(form.render(), DISCARD);
	assert.match(form.render(), /draft/);
	form.press(KEY.ctrlC);
	assert.equal((await pending).status, "cancelled");
});

test("untouched forms and opted-out forms dismiss immediately", async () => {
	for (const dirty of [false, true]) {
		quietConfig();
		if (dirty) {
			const config = await getAskConfigStore().getConfig();
			getAskConfigStore().setConfig({
				...config,
				behaviour: { ...DEFAULT_ASK_CONFIG.behaviour, confirmDismissWhenDirty: false },
			});
		}
		const host = fakePi();
		const pending = runAskFlow(host.ctx, PARAMS);
		await tick();
		const form = host.forms[0]!;
		if (dirty) form.press(KEY.enter);
		form.press(KEY.escape);
		assert.ok(host.focusIs("editor"));
		assert.equal((await pending).status, "cancelled");
	}
});
