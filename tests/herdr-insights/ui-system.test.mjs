import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

function createElement(type) {
  const node = { type, calls: [], childNodes: [], style: {} };
  let element;
  const methods = {
    child(value) {
      node.calls.push(["child", [value]]);
      node.childNodes.push(value);
      return element;
    },
    children(values) {
      node.calls.push(["children", [values]]);
      node.childNodes.push(...values);
      return element;
    },
    when(condition, branch) {
      if (condition) branch(element);
      return element;
    },
    id(value) {
      node.calls.push(["id", [value]]);
      node.style.id = value;
      return element;
    },
  };
  element = new Proxy(node, {
    get(target, property) {
      if (property in methods) return methods[property];
      if (property in target) return target[property];
      if (typeof property === "symbol") return undefined;
      return (...args) => {
        node.calls.push([property, args]);
        return element;
      };
    },
  });
  return element;
}

globalThis.__uiTestNative = { create: createElement };
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const create = 'const el = () => globalThis.__uiTestNative.create();';
    const source = specifier === "gpui-kit" ? `${create} export const div = el;`
      : specifier === "gpui-base" ? `${create} export const v_flex = el;
        export const h_flex = () => globalThis.__uiTestNative.create("h_flex");
        export const Button = { new: el }, Toggle = { new: () => globalThis.__uiTestNative.create("Toggle") };` : null;
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});
const { button, card, segmented, statCell, toggleSwitch, tokens } =
  await import("../../herdr-insights/mods/insights/ui.js");
hook.deregister();

const darkTheme = {
  background: "#101010",
  canvas: "#0b0b0b",
  surface: "#181818",
  popover: "#1c1c1c",
  raised: "#222222",
  hover: "#292929",
  selected: "#303030",
  border: "#333333",
  input: "#3b3b3b",
  foreground: "#f5f5f5",
  muted: "#9a9a9a",
  dim: "#707070",
  accent: "#5aa7ff",
  accent_foreground: "#06101d",
  solid: "#f5f5f5",
  solid_foreground: "#111111",
  blocked: "#ff6b6b",
  done: "#5bd48a",
  ansi1: "#ff6b6b",
  ansi2: "#5bd48a",
};

const lightTheme = {
  background: "#ffffff",
  canvas: "#f6f6f6",
  surface: "#ffffff",
  popover: "#ffffff",
  raised: "#f1f1f1",
  hover: "#ececec",
  selected: "#e8e8e8",
  border: "#dddddd",
  input: "#cccccc",
  foreground: "#1a1a1a",
  muted: "#666666",
  dim: "#888888",
  accent: "#2563eb",
  accent_foreground: "#ffffff",
  solid: "#1a1a1a",
  solid_foreground: "#ffffff",
  blocked: "#c62828",
  done: "#18794e",
  ansi1: "#c62828",
  ansi2: "#18794e",
};

const callsFor = (element, name) => element.calls.filter(([call]) => call === name);
const lastCall = (element, name) => callsFor(element, name).at(-1);
const colorOf = (element, name) => lastCall(element, name)?.[1][0];

test("light and dark cards and primary actions use Herdr's paired colors", () => {
  for (const raw of [darkTheme, lightTheme]) {
    const c = tokens(raw);
    const surface = card(c);
    assert.equal(colorOf(surface, "bg"), raw.surface);
    assert.equal(colorOf(surface, "rounded"), 8);
    assert.equal(colorOf(surface, "border_color"), raw.border);
    assert.equal(callsFor(surface, "border_1").length, 1);

    const save = button("save", "Save", assert.fail, c, { variant: "primary" });
    assert.equal(colorOf(save, "bg"), raw.solid);
    assert.equal(colorOf(save.childNodes[0], "text_color"), raw.solid_foreground);
    assert.equal(colorOf(save, "rounded"), 6);
    const focusTarget = createElement("focus");
    colorOf(save, "focus")(focusTarget);
    assert.equal(colorOf(focusTarget, "border_color"), raw.accent);
  }
});

test("a compact stat exposes its exact value on hover", () => {
  const stat = statCell("Input", "1.2M", tokens(darkTheme), { tooltip: "1,234,567 input tokens" });
  const value = stat.childNodes.find((node) => colorOf(node, "tooltip"));
  assert.deepEqual(value.childNodes, ["1.2M"]);
  assert.equal(colorOf(value, "tooltip"), "1,234,567 input tokens");
});

test("a disabled action never runs its handler", () => {
  let saves = 0;
  const save = () => { saves += 1; };
  const c = tokens(darkTheme);
  const enabled = button("save", "Save", save, c, { variant: "primary" });
  const disabled = button("save", "Save", save, c, { variant: "primary", disabled: true });
  assert.equal(colorOf(disabled, "disabled"), true);
  colorOf(disabled, "on_click")({}, {});
  assert.equal(saves, 0);
  colorOf(enabled, "on_click")({}, {});
  assert.equal(saves, 1);
});

test("segment selection exposes state and sends the chosen value", () => {
  const c = tokens(darkTheme);
  const selected = [];
  const group = segmented("period", [
    { key: "week", label: "Week" },
    { key: "month", label: "Month" },
  ], "month", (value) => selected.push(value), c);
  const [week, month] = group.childNodes;
  assert.equal(colorOf(week, "selected"), false);
  assert.equal(colorOf(month, "selected"), true);
  const cx = { notify() {} };
  colorOf(month, "on_click")({}, cx);
  assert.deepEqual(selected, [], "activating the selected segment is a no-op");
  colorOf(week, "on_click")({}, cx);
  assert.deepEqual(selected, ["week"]);
});

test("the settings toggle aligns its thumb to both endpoints and keeps native change handling", () => {
  const c = tokens(darkTheme);
  const changes = [];
  let notifications = 0;
  const cx = { notify() { notifications += 1; } };
  for (const checked of [false, true]) {
    const toggle = toggleSwitch("cache", checked, (value, context) => changes.push([value, context]), c, {
      label: "Include cache",
    });
    assert.equal(toggle.type, "Toggle");
    assert.equal(colorOf(toggle, "pressed"), checked);
    assert.equal(colorOf(toggle, "accessibility_label"), "Include cache");
    colorOf(toggle, "on_change")(!checked, cx);

    const [row] = toggle.childNodes;
    assert.equal(row.type, "h_flex");
    assert.equal(callsFor(row, "w_full").length, 1, "the thumb's row spans the padded track");
    assert.equal(callsFor(row, "justify_start").length, checked ? 0 : 1);
    assert.equal(callsFor(row, "justify_end").length, checked ? 1 : 0);
    assert.equal(row.childNodes.length, 1);
    assert.equal(callsFor(row.childNodes[0], "ml").length, 0, "the thumb does not use a positional margin");
  }
  assert.deepEqual(changes, [[true, cx], [false, cx]]);
  assert.equal(notifications, 2);
});
