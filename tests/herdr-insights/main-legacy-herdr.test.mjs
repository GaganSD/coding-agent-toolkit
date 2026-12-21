import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const sourceDirectory = new URL("../../herdr-insights/mods/insights/", import.meta.url).href;

const state = {
  execCalls: [],
  runtimeReads: [],
  props: {},
};

globalThis.__legacyInsightsHost = state;

// Older Herdr builds have no `checking` export at all. Keep this fake module
// genuinely missing it so a named import would fail module linking.
const hostModules = {
  "gpui-kit": `
    export class View {}
    export const div = () => ({});
    export const svg = () => ({});
  `,
  "gpui-base": `
    const element = () => new Proxy({}, { get: () => () => ({}) });
    export const v_flex = element, h_flex = element;
    export const Button = { new: element }, Toggle = { new: element };
    export const Input = { new: element }, Editor = { new: element };
    export const InputState = { new: element };
    export const EditorState = { new: element };
    export const Popover = { new: element };
    export const Scrollbar = { new: element, horizontal: element, vertical: element };
    export const VirtualListScrollHandle = { new: () => ({ scroll_to_item() {}, release() { return true; } }) };
    export const v_virtual_list = element;
  `,
  herdr: `
    const host = globalThis.__legacyInsightsHost;
    export const exec = (command, args, options) => {
      host.execCalls.push({ command, args, options });
      return new Promise(() => {});
    };
    export const appHome = () => "/app";
    export const home = () => "/home";
    export const theme = () => ({});
    export const settings = () => ({});
    export const nextCommand = () => new Promise(() => {});
    export const panes = () => [];
    export const props = () => host.props;
    export const run = () => {};
    export const readTextFile = async (path) => {
      host.runtimeReads.push(path);
      return null;
    };
    export const writeTextFile = async () => null;
    export const pickFolder = async () => null;
    export const notify = () => "toast";
    export const closeOverlay = () => null;
    export const openOverlay = () => "overlay";
    export const spaces = () => [];
    export const machines = () => [];
  `,
};
const fsStub = `
  export const mkdir = async () => {};
  export const exists = async () => false;
  export const unlink = async () => {};
  export const writeFile = async () => {};
`;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = specifier === "fs/promises" && context.parentURL === `${sourceDirectory}main.js`
      ? fsStub : hostModules[specifier];
    return typeof source === "string"
      ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});
const { default: LegacyInsights } = await import("../../herdr-insights/mods/insights/main.js");
hook.deregister();

const flush = () => new Promise((resolve) => setImmediate(resolve));

function liveCx() {
  const calls = { notify: 0, spawn: 0, timers: [], after: [] };
  const cx = {
    notify() { calls.notify += 1; },
    focus_handle() { return { focus() {}, is_focused() { return false; }, release() { return true; } }; },
    spawn(fn) {
      calls.spawn += 1;
      const done = Promise.resolve().then(() => fn(cx));
      return { cancel() {}, done };
    },
    timer: {
      every(ms, fn) {
        const timer = { ms, fn, cancel() {} };
        calls.timers.push(timer);
        return timer;
      },
      after(ms, fn) {
        const timer = { ms, fn, cancel() {} };
        calls.after.push(timer);
        return timer;
      },
    },
  };
  return { cx, calls };
}

test("dashboard init runs when the herdr module omits checking", async () => {
  const { cx, calls } = liveCx();
  const instance = new LegacyInsights();
  instance.init({}, cx);
  await flush();
  await flush();

  assert.deepEqual(state.runtimeReads, ["/app/mods/insights/runtime.json"]);
  assert.equal(state.execCalls.length, 1);
  assert.equal(state.execCalls[0].command, "node");
  assert.equal(state.execCalls[0].args[1], "snapshot");
  assert.equal(instance.nodeBinary, "node");
  assert.equal(calls.timers.length, 2, "the refresh interval and progress poll start normally");
  assert.ok(calls.spawn >= 2, "runtime resolution and the collector command loop started");
  instance.close();
});
