import assert from "node:assert/strict";
import test from "node:test";
import { measureFootprint } from "../scripts/footprint.ts";

test("host-built search declarations stay within context budgets", async () => {
	const prior = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("Footprint measurement must be offline"); };
	try {
		const sample = await measureFootprint();
		assert.ok(sample.modes.default.estimatedTokens <= 400, JSON.stringify(sample.modes.default));
		assert.ok(sample.modes.research.estimatedTokens <= 400, JSON.stringify(sample.modes.research));
	} finally { globalThis.fetch = prior; }
});
