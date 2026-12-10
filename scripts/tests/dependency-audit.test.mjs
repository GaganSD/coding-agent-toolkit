import assert from "node:assert/strict";
import test from "node:test";
import { classifyAdvisories, parseScan } from "../dependency-audit.mjs";

const finding = (overrides = {}) => ({
  id: "SNYK-JS-DIFF-24169313",
  name: "diff",
  version: "8.0.4",
  severity: "high",
  from: ["@gagansd/pi-web-search@0.5.0", "@earendil-works/pi-coding-agent@1.8.0", "diff@8.0.4"],
  ...overrides,
});
const scan = (...vulnerabilities) => parseScan(vulnerabilities.length ? 1 : 0,
  JSON.stringify({ ok: vulnerabilities.length === 0, vulnerabilities }));

test("a host-only bump does not introduce its unchanged vulnerable development dependency", () => {
  const before = scan(finding());
  const after = scan(finding({ from: ["@gagansd/pi-web-search@0.5.1", "@earendil-works/pi-coding-agent@1.9.0", "diff@8.0.4"] }));
  assert.deepEqual(classifyAdvisories(after, before), { introduced: [], inherited: after });
});

test("an added path, changed vulnerable version, new advisory, or higher severity remains blocking", () => {
  const before = scan(finding());
  const after = scan(finding(),
    finding({ from: ["root@1.0.0", "another-parent@2.0.0", "diff@8.0.4"] }),
    finding({ version: "9.0.0", from: ["root@1.0.0", "@earendil-works/pi-coding-agent@1.8.0", "diff@9.0.0"] }),
    finding({ id: "SNYK-JS-DIFF-NEW" }),
    finding({ severity: "critical" }));
  assert.deepEqual(classifyAdvisories(after, before), { introduced: after.slice(1), inherited: before });
});

test("fixed advisories disappear and a strict scan blocks all findings", () => {
  const before = scan(finding());
  assert.deepEqual(classifyAdvisories(scan(), before), { introduced: [], inherited: [] });
  assert.deepEqual(classifyAdvisories(before, []), { introduced: before, inherited: [] });
});

test("scanner errors, inconsistent statuses, and malformed JSON never pass as a clean baseline", () => {
  assert.deepEqual(scan(), []);
  for (const status of [2, 3, null]) {
    assert.throws(() => parseScan(status, '{"ok":true,"vulnerabilities":[]}'), /did not complete/);
  }
  assert.throws(() => parseScan(0, '{}'), /Unexpected Snyk dependency report/);
  assert.throws(() => parseScan(1, '{"ok":false,"vulnerabilities":[]}'), /Unexpected Snyk dependency report/);
  assert.throws(() => parseScan(1, 'not JSON'), SyntaxError);
  assert.throws(() => scan(finding({ from: ["root@1.0.0"] })), /invalid advisory/);
});
