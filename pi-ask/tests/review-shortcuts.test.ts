import assert from "node:assert/strict";
import test from "node:test";
import { runAskFlow } from "../src/ui/controller.ts";
import { ONE } from "./support/background.ts";
import { fakePi, quietConfig, tick } from "./support/fake-pi.ts";

test("a review shortcut acts only on a second press of the same digit", async () => {
	for (const [digit, action, status] of [
		["1", "Submit", "submitted"],
		["2", "Cancel", "cancelled"],
	]) {
		quietConfig();
		const host = fakePi();
		const pending = runAskFlow(host.ctx, ONE("scope"));
		await tick();
		const form = host.forms[0]!;
		form.press("\t");
		assert.match(form.render(), /Press 1 or 2 twice/);
		form.press(digit === "1" ? "2" : "1", digit!);
		assert.ok(host.focusIs("form"));
		assert.match(form.render(), new RegExp(`Press ${digit} again to ${action}`));
		form.press(digit!);
		assert.equal((await pending).status, status);
	}
});
