import assert from "node:assert/strict";
import test from "node:test";
import { withInsightsToolbar } from "../../herdr-insights/scripts/toolbar.mjs";
import { SINGLE_TOOLBAR_CONTENT } from "./install-fixtures.mjs";

test("layout composition keeps the original tabs code and points the toolbar at one mod", () => {
  const tabs = { id: "tabs", type: "block", size: { px: 42 }, window_drag: true, content: { mod: "tabs", props: { custom: true } } };
  const original = { id: "root", type: "column", theme: "ink", children: [tabs, { id: "main", type: "block", content: { tab: "active" } }] };
  const snapshot = structuredClone(original);
  const integrated = withInsightsToolbar(original, "darwin");
  assert.deepEqual(original, snapshot, "input must not be mutated");
  assert.equal(integrated.theme, "ink");
  assert.deepEqual(integrated.children[1], original.children[1]);
  const row = integrated.children[0];
  assert.equal(row.id, "tabs", "keep existing height/click-state ID on wrapper");
  assert.equal(row.type, "row");
  assert.deepEqual(row.size, { px: 42 });
  assert.equal(row.window_drag, true);
  assert.equal(row.resizable, false);
  assert.deepEqual(row.children[0].content, tabs.content);
  assert.deepEqual(row.children[0].size, { weight: 1 });
  assert.deepEqual(row.children[1].content, SINGLE_TOOLBAR_CONTENT, "the button follows tabs on macOS");
  assert.deepEqual(row.children[1].size, { px: 104 });
  assert.throws(() => withInsightsToolbar(integrated), /already contains/);
  assert.throws(() => withInsightsToolbar({ id: "root", type: "row", children: [] }), /cannot be integrated safely/);
  assert.throws(() => withInsightsToolbar({ id: "root", type: "row", children: [tabs, tabs] }), /cannot be integrated safely/);
  const notMod = { id: "tabs", type: "block", content: { tab: "active" } };
  assert.throws(() => withInsightsToolbar({ id: "root", type: "row", children: [notMod] }), /cannot be integrated safely/);
});

test("off macOS the button leads, so a cloned tab bar's own window buttons stay last", () => {
  const content = { mod: "tabs-graph" };
  for (const platform of ["win32", "linux"]) {
    const layout = { id: "root", type: "column", children: [{ id: "tabs", type: "block", content }] };
    const [button, bar] = withInsightsToolbar(layout, platform).children[0].children;
    assert.deepEqual(button.content, SINGLE_TOOLBAR_CONTENT, platform);
    assert.deepEqual(bar.content, content, "the original custom tab bar remains last");
  }
});
