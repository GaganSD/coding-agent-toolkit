import assert from "node:assert/strict";
import test from "node:test";
import { measureAskToolFootprint } from "../scripts/footprint.ts";
import { ALL_ASK_FEATURES, NO_ASK_FEATURES } from "../src/features.ts";

/** Est. tokens, measured exactly as `npm run tokens` does. */
const CEILING_ALL_ENABLED = 450;
const CEILING_EXPIRY_DISABLED = 420;

test("ask_user footprint stays under the ceiling with everything enabled", () => {
	const { totalTokens } = measureAskToolFootprint({
		features: ALL_ASK_FEATURES,
	});
	assert.ok(
		totalTokens <= CEILING_ALL_ENABLED,
		`${totalTokens} est. tokens exceeds the ${CEILING_ALL_ENABLED} ceiling`
	);
});

test("ask_user footprint stays under the lower ceiling with expiry disabled", () => {
	for (const features of [
		{ ...ALL_ASK_FEATURES, expiry: false },
		NO_ASK_FEATURES,
	]) {
		const { totalTokens } = measureAskToolFootprint({ features });
		assert.ok(
			totalTokens <= CEILING_EXPIRY_DISABLED,
			`${totalTokens} est. tokens exceeds the ${CEILING_EXPIRY_DISABLED} ceiling`
		);
	}
});
