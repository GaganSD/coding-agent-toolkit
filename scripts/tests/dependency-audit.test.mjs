import assert from "node:assert/strict";
import test from "node:test";
import { classifyAdvisories, parseScan } from "../dependency-audit.mjs";

const finding = (overrides = {}) => ({
  id: "SNYK-JS-DIFF-24169313",
  name: "diff",
  version: "9.0.0",
  severity: "high",
  from: ["pi-slate@0.4.3", "diff@9.0.0"],
  ...overrides,
});
const hostFinding = (overrides = {}) => finding({
  version: "8.0.4",
  from: ["@gagansd/pi-web-search@0.5.0", "@earendil-works/pi-coding-agent@1.8.0", "diff@8.0.4"],
  ...overrides,
});
const scan = (...vulnerabilities) => parseScan(vulnerabilities.length ? 1 : 0,
  JSON.stringify({ ok: vulnerabilities.length === 0, vulnerabilities }));

test("advisories pulled in by the Pi host never block, whether inherited or new", () => {
  const before = scan(hostFinding());
  const after = scan(
    hostFinding({ from: ["@gagansd/pi-web-search@0.5.1", "@earendil-works/pi-coding-agent@1.9.0", "diff@8.0.4"] }),
    hostFinding({ id: "SNYK-JS-UNDICI-NEW", name: "undici", version: "8.12.4", severity: "critical", fixedIn: ["8.13.0"],
      from: ["root@1.0.0", "@earendil-works/pi-coding-agent@1.9.0", "undici@8.12.4"] }));
  assert.deepEqual(classifyAdvisories(after, before), { blocking: [], host: after, known: [] });
  assert.deepEqual(classifyAdvisories(after, undefined), { blocking: [], host: after, known: [] });
});

test("an inherited advisory in our own dependencies does not block an unrelated change", () => {
  const before = scan(finding());
  const after = scan(finding({ from: ["pi-slate@0.4.4", "diff@9.0.0"] }));
  assert.deepEqual(classifyAdvisories(after, before), { blocking: [], host: [], known: after });
});

test("an added path, changed vulnerable version, new advisory, or higher severity blocks", () => {
  const before = scan(finding());
  const after = scan(finding(),
    finding({ from: ["root@1.0.0", "another-parent@2.0.0", "diff@9.0.0"] }),
    finding({ version: "9.0.1", from: ["root@1.0.0", "diff@9.0.1"] }),
    finding({ id: "SNYK-JS-DIFF-NEW" }),
    finding({ severity: "critical" }));
  assert.deepEqual(classifyAdvisories(after, before), { blocking: after.slice(1), host: [], known: before });
});

test("without a baseline, only advisories with a published fix block", () => {
  const unfixable = scan(finding());
  const fixable = scan(finding({ fixedIn: ["9.0.1"] }));
  assert.deepEqual(classifyAdvisories(unfixable, undefined), { blocking: [], host: [], known: unfixable });
  assert.deepEqual(classifyAdvisories(fixable, undefined), { blocking: fixable, host: [], known: [] });
  assert.deepEqual(classifyAdvisories(scan(), scan(finding())), { blocking: [], host: [], known: [] });
});

test("scanner errors, inconsistent statuses, and malformed JSON never pass as a clean scan", () => {
  assert.deepEqual(scan(), []);
  for (const status of [2, 3, null]) {
    assert.throws(() => parseScan(status, '{"ok":true,"vulnerabilities":[]}'), /did not complete/);
  }
  assert.throws(() => parseScan(0, '{}'), /Unexpected Snyk dependency report/);
  assert.throws(() => parseScan(1, '{"ok":false,"vulnerabilities":[]}'), /Unexpected Snyk dependency report/);
  assert.throws(() => parseScan(1, 'not JSON'), SyntaxError);
  assert.throws(() => scan(finding({ from: ["root@1.0.0"] })), /invalid advisory/);
  assert.throws(() => scan(finding({ fixedIn: "9.0.1" })), /invalid advisory/);
});
