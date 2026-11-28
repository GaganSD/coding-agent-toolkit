import assert from "node:assert/strict";
import test from "node:test";

import { assertSupportedNodeVersion } from "../../herdr-insights/scripts/lib.mjs";

test("installation requires Node 22.15 or newer", () => {
  assert.throws(() => assertSupportedNodeVersion("22.14.99"), /Node >=22\.15 is required/);
  assert.doesNotThrow(() => assertSupportedNodeVersion("22.15.0"));
  assert.doesNotThrow(() => assertSupportedNodeVersion("24.0.0"));
});
