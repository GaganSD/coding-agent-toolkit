import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { SlateDiagnostics } from "../extensions/pi-slate/diagnostics.ts";

test("optional adapter failures are isolated, quarantined, and do not retain exception secrets", () => {
  const diagnostics = new SlateDiagnostics();
  let calls = 0;
  const fail = () => { calls++; throw new Error("SECRET credential and host internals"); };
  assert.equal(diagnostics.attempt("sidebar", "Native layout retained; split adapter failed.", fail, () => false), false);
  assert.equal(diagnostics.attempt("sidebar", "Native layout retained; split adapter failed.", fail, () => false), false);
  assert.equal(calls, 1);
  diagnostics.active("sidebar", "must not erase a quarantined failure");
  assert.equal(diagnostics.attempt("transcript", "Unused", () => 42, () => 0), 42, "unrelated features still work");
  const report = diagnostics.report("0.2.0", "99.0.0", ["sidebar", "editor"]);
  assert.match(report, /sidebar\s+○\s+fallback in use/);
  assert.match(report, /Native layout retained/);
  assert.doesNotMatch(report, /SECRET|credential|host internals|Warning|Error/);
  diagnostics.reset();
  assert.equal(diagnostics.attempt("sidebar", "Unused", () => true, () => false), true);
  assert.deepEqual(diagnostics.snapshot(), []);
});

test("expected missing capabilities remain recoverable and snapshots cannot mutate diagnostics", () => {
  const diagnostics = new SlateDiagnostics();
  diagnostics.fallback("transcript", "Native transcript retained; no compatible chat container.");
  diagnostics.active("transcript", "Message window mounted.");
  const snapshot = diagnostics.snapshot();
  snapshot[0]!.detail = "mutated";
  assert.equal(diagnostics.snapshot()[0]!.detail, "Message window mounted.");
  assert.match(diagnostics.report("0.2.0", "1.5.2", []), /Surfaces\nnone\n\nFeatures/);
});

test("diagnostics align statuses and notes, and explain only inactive features", () => {
  const diagnostics = new SlateDiagnostics();
  const reason = "Native layout retained; sidebar needs a compatible fullscreen viewport.";
  diagnostics.active("command-catalog", "catalog available");
  diagnostics.fallback("sidebar", reason);
  const report = (width?: number) => diagnostics.report("0.4.3", "1.9.0", ["editor", "sidebar"], width);
  assert.equal(report(), [
    "Slate 0.4.3 · Pi 1.9.0", "Surfaces", "editor, sidebar", "", "Features",
    "command-catalog  ●  catalog available",
    "sidebar          ○  fallback in use",
    "                    " + reason,
  ].join("\n"));
  for (const width of [16, 36, 70]) {
    const lines = report(width).split("\n");
    assert(lines.every(line => visibleWidth(line) <= width), `report overflows ${width} columns`);
    assert.match(report(width), /command-catalog/);
    assert.match(lines.map(line => line.trim()).join(" "), /Native layout retained; sidebar needs a compatible fullscreen viewport\./);
  }
  diagnostics.active("sidebar", "sidebar mounted");
  assert.match(report(), /sidebar\s+●\s+sidebar mounted/);
  assert.doesNotMatch(report(), /Native layout retained|fallback in use|\x1b/);
});
