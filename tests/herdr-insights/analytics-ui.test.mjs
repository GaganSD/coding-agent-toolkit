import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { gzipSync } from "node:zlib";
import { applyMachineSettings } from "../../herdr-insights/mods/insights/core/machines.mjs";

import * as analytics from "../../herdr-insights/mods/insights/analytics.js";
import { stateFileText, timeZoneStoreKey } from "../../herdr-insights/mods/insights/remote.mjs";

const { buildHeatmap, compactDashboard, deriveDashboard } = analytics;
const remoteTimeZone = "America/Los_Angeles";
const remoteFilesDir = `/app/data/insights/machines/${timeZoneStoreKey(remoteTimeZone)}`;

function fakeNativeElement() {
  const node = { calls: [], childNodes: [], style: {} };
  let element;
  const methods = {
    child(value) { node.childNodes.push(value); return element; },
    children(values) { node.childNodes.push(...values); return element; },
    when(condition, branch) { if (condition) branch(element); return element; },
    w(value) { node.style.width = value; return element; },
    whitespace_nowrap() { node.style.whitespace = "nowrap"; return element; },
    items_start() { node.style.alignItems = "start"; return element; },
    flex_wrap() { node.style.flexWrap = "wrap"; return element; },
    min_w(value) { node.style.minWidth = value; return element; },
    flex_basis(value) { node.style.flexBasis = value; return element; },
    flex_grow(value) { node.style.flexGrow = value; return element; },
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

globalThis.__insightsTestNative = { create: fakeNativeElement };

globalThis.__insightsTestHostCalls = { inputStates: 0, editorStates: 0 };

function fakeTextState(initial) {
  const state = {
    text: String(initial),
    released: false,
    focused: false,
    handlers: new Map(),
    value() { return state.text; },
    set_value(value) { state.text = String(value); },
    on(name, handler) { state.handlers.set(name, handler); },
    focus() {
      state.focused = true;
      state.handlers.get("focus")?.({}, { notify() {} });
    },
    blur() {
      state.focused = false;
      state.handlers.get("blur")?.({}, { notify() {} });
    },
    release() { state.released = true; },
  };
  return state;
}

globalThis.__insightsTestInputState = {
  new(options = {}) {
    globalThis.__insightsTestHostCalls.inputStates += 1;
    return fakeTextState(options.value ?? "");
  },
};

globalThis.__insightsTestEditorState = {
  new(options = {}) {
    globalThis.__insightsTestHostCalls.editorStates += 1;
    return fakeTextState(options.value ?? "{}");
  },
};

// Stub only the host modules. Insights and its helpers are loaded unchanged.
const hostModules = {
  "gpui-kit": `
    export class View {}
    export const div = () => globalThis.__insightsTestNative.create();
    export const svg = (path) => globalThis.__insightsTestNative.create().asset(path);
  `,
  "gpui-base": `
    const element = () => globalThis.__insightsTestNative.create();
    export const v_flex = element, h_flex = element;
    export const Button = { new: element }, Toggle = { new: element };
    export const Input = { new: element }, Editor = { new: element };
    export const InputState = globalThis.__insightsTestInputState;
    export const EditorState = globalThis.__insightsTestEditorState;
    export const Scrollbar = {
      new: element, horizontal: element, vertical: (id) => element().scrollbar(id),
    };
    export const VirtualListScrollHandle = {
      new() {
        const handle = {
          calls: [],
          scroll_to_item(index, strategy) { handle.calls.push([index, strategy]); },
          scroll_to_bottom() {},
          release() { handle.released = true; return true; },
        };
        (globalThis.__insightsTestScrollHandles ??= []).push(handle);
        return handle;
      },
    };
    export const v_virtual_list = (id, item_count, item_sizes, get_key, render) => {
      const el = element();
      el._virtualList = { id, item_count, item_sizes, get_key, render };
      (globalThis.__insightsTestVirtualLists ??= []).push(el);
      return el;
    };
    export const Popover = {
      new() {
        return {
          trigger(value) { this.triggerEl = value; return this; },
          open(value) { this.openState = value; return this; },
          on_open_change(handler) { this.onOpenChange = handler; return this; },
          content(value) { this.contentEl = value; return this; },
        };
      },
    };
  `,
  herdr: `
    export const appHome = () => "/app", home = () => "/home", theme = () => ({});
    export const settings = () => globalThis.__insightsTestSettings ?? ({});
    export const machines = () => globalThis.__insightsTestHerdr.machines();
    ${["nextCommand", "exec", "readTextFile", "writeTextFile", "pickFolder", "notify",
      "panes", "props", "run", "spaces", "window", "watchFolder", "checking", "closeOverlay", "openOverlay"].map((name) =>
      `export const ${name} = (...args) => globalThis.__insightsTestHerdr.${name}(...args);`).join("\n")}
  `,
};
const sourceDirectory = new URL("../../herdr-insights/mods/insights/", import.meta.url).href;
const fsStub = ["exists", "mkdir", "unlink", "writeFile"].map((name) =>
  `export const ${name} = (...args) => globalThis.__insightsTestHerdr.${name}(...args);`).join("\n");
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = specifier === "fs/promises" && context.parentURL === `${sourceDirectory}main.js`
      ? fsStub : hostModules[specifier];
    return typeof source === "string"
      ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});
const [ui, main] = await Promise.all([
  import("../../herdr-insights/mods/insights/ui.js"),
  import("../../herdr-insights/mods/insights/main.js"),
]);
hook.deregister();
const { default: Insights, presentationKey } = main;

function optionArgument(args) {
  const index = args.indexOf("--options");
  return index >= 0 ? JSON.parse(args[index + 1]) : {};
}

function configArgument(args) {
  return JSON.parse(args[args.indexOf("--config") + 1]);
}

function editInput(input, value) {
  input.set_value(value);
  input.handlers.get("change")();
}

function compactSnapshotFor(snapshot) {
  const { rows, ...rest } = snapshot;
  return { ...rest, rowCount: rows.length };
}

function presentationFor(snapshot, options, command = "snapshot") {
  return {
    version: 1,
    kind: "insights-presentation",
    command,
    options,
    snapshot: compactSnapshotFor(snapshot),
    dashboard: compactDashboard(deriveDashboard(snapshot, options)),
    error: null,
  };
}

function useHerdr({ readTextFile, execResult } = {}) {
  const state = {
    commands: [], execCalls: [], panes: [], props: {}, runtimeReads: [], spaces: [],
    exportFolder: "/exports", exportWrites: [], notifications: [], checking: false,
    closedOverlays: [], overlays: [], nextCommandResolvers: [], windowOpen: false,
    visible: true, watches: [],
  };
  state.herdr = {
    appHome: () => "/app",
    home: () => "/home",
    theme: () => ({}),
    settings: () => ({}),
    checking: () => Boolean(state.checking),
    window: () => ({ platform: "macos", visible: state.visible !== false, active: state.visible !== false }),
    nextCommand: () => new Promise((resolve) => { state.nextCommandResolvers.push(resolve); }),
    panes: () => state.panes,
    props: () => state.props,
    run: (...args) => {
      state.commands.push(args);
      if (args[0] === "mod.open" && args[1]?.name === "insights") state.windowOpen = !state.windowOpen;
    },
    closeOverlay: (id) => { state.closedOverlays.push(id); return null; },
    openOverlay: (spec) => {
      state.overlays.push(spec);
      return `overlay-${state.overlays.length}`;
    },
    spaces: () => state.spaces,
    machines: () => state.machines,
    exists: async (path) => {
      (state.existsCalls ??= []).push(path);
      if (state.exists) return Boolean(await state.exists(path));
      if (state.missingRoots) return !state.missingRoots.includes(path);
      return true;
    },
    watchFolder: (dir) => {
      if (state.watchFolder) return state.watchFolder(dir);
      const entry = { dir, cancelled: false, settled: false };
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      entry.promise = promise;
      entry.change = (paths = [dir]) => {
        if (entry.settled) return;
        entry.settled = true;
        resolve(paths);
      };
      entry.fail = (error = new Error("watch failed")) => {
        if (entry.settled) return;
        entry.settled = true;
        reject(error);
      };
      promise.cancel = () => {
        if (entry.cancelled) return;
        entry.cancelled = true;
        if (!entry.settled) {
          entry.settled = true;
          resolve([]);
        }
      };
      state.watches.push(entry);
      return promise;
    },
    mkdir: async (dir) => { (state.mkdirs ??= []).push(dir); },
    unlink: async (file) => { delete state.files?.[file]; },
    writeFile: async (file, text) => { (state.files ??= {})[file] = String(text); },
    readTextFile: async (path) => {
      state.runtimeReads.push(path);
      if (readTextFile) {
        const value = await readTextFile(path);
        if (value !== undefined) return value;
      }
      return state.files?.[path] ?? null;
    },
    writeTextFile: async (path, text, expected) => {
      state.exportWrites.push({ path, text, expected });
      const current = state.files?.[path] ?? null;
      if (current !== expected) throw new Error("stale snapshot");
      (state.files ??= {})[path] = String(text);
      return null;
    },
    pickFolder: async () => state.exportFolder,
    notify: (notification) => {
      state.notifications.push(notification);
      return "toast-1";
    },
    exec: async (command, args, execOptions) => {
      state.execCalls.push({ command, args, options: execOptions });
      if (args[1] === "publish-remote") {
        const [, , source, destination, kind] = args;
        assert.ok(source.startsWith(`${destination}.tmp-`), "publish from a temporary sibling");
        let disabled = null;
        if (kind === "settings") {
          const saved = JSON.parse(state.files[destination] ?? JSON.stringify({ disabled: state.initialRemoteDisabled }));
          const settings = applyMachineSettings(saved, JSON.parse(state.files[source]));
          disabled = settings.disabled;
          state.files[destination] = JSON.stringify(settings);
        } else {
          state.files[destination] = state.files[source];
        }
        delete state.files[source];
        return { code: 0, stdout: JSON.stringify(disabled), stderr: "" };
      }
      if (execResult) return execResult(command, args, state);
      const options = optionArgument(args);
      const payload = presentationFor(savedSnapshot(), options, args[1] ?? "snapshot");
      return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
    },
  };
  globalThis.__insightsTestHerdr = state.herdr;
  return state;
}

function liveCx() {
  const calls = { notify: 0, spawn: 0, timers: [], after: [], handles: [] };
  const cx = {
    calls,
    notify() { calls.notify += 1; },
    focus_handle() {
      const handle = {
        focused: false,
        released: false,
        focus() { handle.focused = true; },
        is_focused() { return handle.focused; },
        release() { handle.released = true; return true; },
      };
      calls.handles.push(handle);
      return handle;
    },
    spawn(fn) {
      calls.spawn += 1;
      let cancelled = false;
      const done = Promise.resolve().then(() => (cancelled ? undefined : fn(cx)));
      return { cancel() { cancelled = true; return done; }, done };
    },
    timer: {
      every(ms, fn) {
        const timer = { ms, fn, cancel() {} };
        calls.timers.push(timer);
        return timer;
      },
      after(ms, fn) {
        const timer = {
          ms,
          fn: () => fn(cx),
          cancelled: false,
          cancel() { timer.cancelled = true; },
        };
        calls.after.push(timer);
        return timer;
      },
    },
  };
  calls.runAfter = async () => {
    const pending = calls.after.splice(0);
    for (const timer of pending) {
      if (!timer.cancelled) timer.fn();
    }
    await flush();
  };
  return { cx, calls };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeCx() {
  const calls = { notify: 0, spawn: 0, after: [], handles: [] };
  return {
    calls,
    notify() { calls.notify += 1; },
    focus_handle() {
      const handle = {
        focused: false,
        focus() { handle.focused = true; },
        is_focused() { return handle.focused; },
        release() { return true; },
      };
      calls.handles.push(handle);
      return handle;
    },
    spawn() { calls.spawn += 1; return { cancel() {} }; },
    timer: {
      every() { return { cancel() {} }; },
      after() {
        const timer = { cancel() {} };
        calls.after.push(timer);
        return timer;
      },
    },
  };
}

function blankInstance() {
  const instance = Object.create(Insights.prototype);
  instance.loading = false;
  instance.saving = false;
  instance.error = null;
  instance.snapshot = null;
  instance.runtimeReady = true;
  instance.runtimeError = null;
  instance.nodeBinary = "/test/node";
  instance.year = 2024;
  instance.selectedDay = "2024-01-10";
  instance.period = "all";
  instance.filters = { provider: "all", model: "all" };
  instance.heatmapMode = "daily";
  instance.years = [2024];
  instance.dashboard = null;
  instance.dashboardKey = null;
  instance.exporting = false;
  instance.exportTask = null;
  instance.closed = false;
  instance.dashboardPending = null;
  instance.dashboardError = null;
  instance.dashboardTimer = null;
  instance.dashboardTask = null;
  instance.dashboardQueued = false;
  instance.dashboardGeneration = 0;
  instance.remote = new Map();
  instance.sourceInputs = new Map();
  instance.remoteRoster = null;
  instance.registeredRemotes = new Map();
  instance.remoteRevision = 0;
  instance.remoteDisabled = [];
  instance.remoteRequest = 0;
  instance.remoteAppliedRequest = 0;
  instance.refreshWatchdog = null;
  instance.saveWatchdog = null;
  instance.focusedText = new Set();
  instance.textFocused = false;
  instance.windowMode = false;
  instance.overlay = null;
  instance.openOptionIndex = 0;
  instance.handle = {
    focused: false,
    focus() { this.focused = true; },
    is_focused() { return this.focused; },
    release() { return true; },
  };
  instance.filterHandles = new Map(["machine", "source", "provider", "model", "project"].map((field) => [field, {
    focused: false,
    focus() { this.focused = true; },
    is_focused() { return this.focused; },
    release() { return true; },
  }]));
  instance.filterScroll = new Map(["machine", "source", "provider", "model", "project"].map((field) => {
    const handle = {
      calls: [],
      scroll_to_item(index, strategy) { handle.calls.push([index, strategy]); },
      scroll_to_bottom() {},
      release() { handle.released = true; return true; },
    };
    return [field, handle];
  }));
  instance.pendingFilterReveal = null;
  instance.presenterPath = () => "/app/mods/insights/presenter.mjs";
  instance.storePath = () => "/app/data/insights/insights.json";
  return instance;
}

function savedSnapshot() {
  return {
    version: 1,
    generatedAt: "2024-01-10T12:00:00Z",
    lastScanAt: "2024-01-10T12:00:00Z",
    config: {
      profile: { name: "Saved", handle: "saved", avatar: "" },
      includeCache: true,
      weekStartsOn: 0,
      refreshSeconds: 60,
      sources: [{ id: "saved", label: "Saved", adapter: "saved", enabled: true, roots: ["~/saved"] }],
    },
    rows: [],
    stats: { files: 0, filesRead: 0, bytesRead: 0, unchangedFiles: 0, errors: 0 },
    warnings: [],
  };
}

function configDraft() {
  return {
    profile: { name: "Draft", handle: "draft", avatar: "mods/insights/draft.png" },
    includeCache: false,
    weekStartsOn: 1,
    refreshSeconds: 120,
    customTopLevel: { keep: true },
    sources: [{
      id: "custom",
      label: "Custom",
      adapter: "custom",
      enabled: true,
      roots: ["~/custom"],
      mapping: { input: "usage.input" },
      extra: { keep: true },
    }],
  };
}

function findElement(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  for (const child of node.childNodes ?? []) {
    const match = findElement(child, predicate);
    if (match) return match;
  }
  return null;
}

function visibleText(node) {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(visibleText);
  return (node?.childNodes ?? []).flatMap(visibleText);
}

function virtualList(root, id) {
  return findElement(root, (node) => node?._virtualList?.id === id);
}

function renderVirtualList(node, start = 0, end = null) {
  const list = node?._virtualList;
  assert.ok(list, "expected a virtual list node");
  return list.render({ start, end: end ?? list.item_count }, fakeCx());
}

function renderVirtualRow(root, id, index = 0) {
  const list = virtualList(root, id);
  assert.ok(list, `expected virtual list ${id}`);
  return renderVirtualList(list, index, index + 1)[0];
}

test("export writes the current dashboard as Markdown without running the collector", async () => {
  const state = useHerdr();
  const instance = blankInstance();
  const snapshot = savedSnapshot();
  const rows = [{
    day: "2024-01-10",
    session: "s1",
    harness: "pi",
    provider: "openai",
    model: "gpt-test",
    project: "/repo/insights",
    tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
    messages: 1,
    activeMs: 1000,
    longestTaskMs: 1000,
  }];
  instance.snapshot = { ...snapshot, rows, rowCount: rows.length };
  instance.dashboard = compactDashboard(deriveDashboard({ ...snapshot, rows }, {
    filters: instance.filters,
    period: "all",
    year: 2024,
    heatmapMode: "daily",
    selectedDay: "2024-01-10",
    today: "2024-01-10",
  }));
  instance.dashboardKey = presentationKey(instance.snapshot, instance.dashboardOptions());
  const { cx } = liveCx();

  const clickExport = () => {
    const button = findElement(instance.header(ui.tokens({})), (node) =>
      node.calls?.some(([name, args]) => name === "accessibility_label" && args[0] === "Export"));
    assert.ok(button, "the header offers Markdown export");
    button.calls.find(([name]) => name === "on_click")[1][0]({}, cx);
  };
  clickExport();
  await flush();
  await flush();

  assert.equal(state.exportWrites.length, 1);
  assert.match(state.exportWrites[0].path, /^\/exports\/insights-\d{4}-\d{2}-\d{2}-\d{6}\.md$/);
  assert.equal(state.exportWrites[0].expected, null);
  assert.match(state.exportWrites[0].text, /^# Insights — All time/m);
  assert.match(state.exportWrites[0].text, /\| Tokens \| 15 \|/);
  assert.deepEqual(state.execCalls, [], "export must reuse the prepared dashboard, not rescan");
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].level, "success");
  assert.equal(instance.exporting, false);

  state.exportFolder = null;
  clickExport();
  await flush();
  await flush();
  assert.equal(state.exportWrites.length, 1, "cancelling the picker writes nothing");
  assert.equal(state.notifications.length, 1, "cancelling the picker is silent");
  assert.equal(instance.exporting, false);

  instance.filters.provider = "stale";
  instance.exportMarkdown(cx);
  await flush();
  assert.equal(state.exportWrites.length, 1, "a stale dashboard is never exported");
  assert.equal(instance.exporting, false);
});

test("check init keeps the initial loading view without side effects", async () => {
  const state = useHerdr();
  state.checking = true;
  globalThis.__insightsTestHostCalls.inputStates = 0;
  globalThis.__insightsTestHostCalls.editorStates = 0;
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init(undefined, cx);

  await flush();
  assert.equal(instance.loading, true);
  assert.equal(instance.snapshot, null);
  assert.equal(instance.runtimeReady, false);
  assert.deepEqual(state.runtimeReads, []);
  assert.deepEqual(state.execCalls, []);
  assert.deepEqual(state.commands, []);
  assert.deepEqual(state.exportWrites, []);
  assert.deepEqual(state.notifications, []);
  assert.deepEqual(state.files ?? {}, {});
  assert.deepEqual(state.mkdirs ?? [], []);
  assert.deepEqual(calls.timers, []);
  assert.deepEqual(calls.after, []);
  assert.equal(calls.spawn, 0);
  assert.equal(calls.notify, 0);
  assert.deepEqual(globalThis.__insightsTestHostCalls, { inputStates: 0, editorStates: 0 });

  const root = instance.render();
  const text = visibleText(root);
  assert.ok(text.includes("Insights"), "initial render still shows the header");
  assert.ok(text.includes("Loading local insights"), "initial render shows the loading card");
  assert.ok(text.includes("Refreshing…"), "initial render shows the loading status");
  assert.deepEqual(state.execCalls, [], "first render never starts the collector");
  assert.deepEqual(state.runtimeReads, [], "first render never reads runtime.json");
  assert.deepEqual(state.files ?? {}, {}, "first render never writes files");
  assert.deepEqual(state.mkdirs ?? [], [], "first render never creates directories");
  assert.deepEqual(state.commands, []);
  assert.deepEqual(calls.timers, []);
  assert.deepEqual(calls.after, []);
  assert.equal(calls.spawn, 0);
  assert.doesNotThrow(() => instance.close());
});

test("toolbar init starts only its focus command loop, not dashboard work", async () => {
  const state = useHerdr();
  globalThis.__insightsTestHostCalls.inputStates = 0;
  globalThis.__insightsTestHostCalls.editorStates = 0;
  const { cx, calls } = liveCx();
  const instance = new Insights();
  state.props = { mode: "toolbar" };
  instance.init(undefined, cx);

  await flush();
  assert.deepEqual(state.runtimeReads, []);
  assert.deepEqual(state.execCalls, []);
  assert.deepEqual(calls.timers, []);
  assert.deepEqual(calls.after, []);
  assert.equal(calls.spawn, 1, "only the lightweight focus command loop starts");
  assert.equal(state.nextCommandResolvers.length, 1);
  assert.deepEqual(globalThis.__insightsTestHostCalls, { inputStates: 0, editorStates: 0 });
  assert.doesNotThrow(() => instance.close());
});

test("toolbar renders the Insights button and icon without activating it", async () => {
  const state = useHerdr();
  state.spaces = [{ id: "s1", active: true, tabs: [{ id: "t1" }] }];
  state.panes = [];
  const instance = new Insights();
  state.props = { mode: "toolbar" };
  instance.init({}, fakeCx());
  const root = instance.render();
  const button = root.childNodes[0];

  assert.equal(button.childNodes[1], "Insights");
  const [iconPath] = button.childNodes[0].calls.find(([name]) => name === "asset")[1];
  assert.match(await readFile(new URL(`../../herdr-insights/${iconPath}`, import.meta.url), "utf8"), /<svg\b/);
  for (const [method, value] of [["h", 26], ["px", 8], ["gap", 5], ["rounded", 6], ["text_size", 12]]) {
    assert.ok(button.calls.some(([name, args]) => name === method && args[0] === value),
      `${method} matches Herdr's native toolbar control`);
  }
  assert.deepEqual(state.commands, [], "render must have no side effects");

  const focusStyle = root.calls.find(([name]) => name === "focus");
  assert.ok(focusStyle, "the focused toolbar shows a visible indicator");
  const styleTarget = globalThis.__insightsTestNative.create();
  focusStyle[1][0](styleTarget);
  assert.ok(styleTarget.calls.some(([name]) => name === "border_1"), "focus style draws a border");
  assert.ok(styleTarget.calls.some(([name]) => name === "border_color"), "focus style uses the accent color");

  let stopped = false;
  button.calls.find(([name]) => name === "on_mouse_down")[1][1]({}, {
    stop_propagation() { stopped = true; },
  });
  assert.equal(stopped, true);
});

test("toolbar focuses the active space's existing Insights tab", () => {
  const state = useHerdr();
  state.spaces = [
    { id: "s1", active: false, tabs: [{ id: "t2" }] },
    { id: "s2", active: true, tabs: [{ id: "t1" }] },
  ];
  state.panes = [
    { pane: "p-other-space", tab: "t2", mod: "insights", zoomed: false },
    { pane: "p-terminal", tab: "t1", zoomed: false },
    { pane: "p-insights", tab: "t1", mod: "insights", zoomed: false },
  ];
  const instance = new Insights();
  state.props = { mode: "toolbar" };
  instance.init({}, fakeCx());
  const button = instance.render().childNodes[0];
  button.calls.find(([name]) => name === "on_click")[1][0]();
  assert.deepEqual(state.commands, [["pane.focus", { pane: "p-insights" }]]);
  assert.equal(state.windowOpen, false, "the toolbar does not open a window");
});

test("toolbar unzooms another pane in the tab before focusing Insights", () => {
  const state = useHerdr();
  state.spaces = [{ id: "s1", active: true, tabs: [{ id: "t1" }] }];
  state.panes = [
    { pane: "p-terminal", tab: "t1", zoomed: true },
    { pane: "p-insights", tab: "t1", mod: "insights", zoomed: false },
  ];
  const instance = new Insights();
  state.props = { mode: "toolbar" };
  instance.init({}, fakeCx());
  const button = instance.render().childNodes[0];
  button.calls.find(([name]) => name === "on_click")[1][0]();
  assert.deepEqual(state.commands, [
    ["pane.zoom", { pane: "p-terminal" }],
    ["pane.focus", { pane: "p-insights" }],
  ]);
});

test("toolbar creates an Insights tab when the active space has none", () => {
  const state = useHerdr();
  state.spaces = [
    { id: "s1", active: true, tabs: [{ id: "t1" }] },
    { id: "s2", active: false, tabs: [{ id: "t2" }] },
  ];
  state.panes = [
    { pane: "p-terminal", tab: "t1", zoomed: false },
    { pane: "p-other-space", tab: "t2", mod: "insights", zoomed: false },
  ];
  const instance = new Insights();
  state.props = { mode: "toolbar" };
  instance.init({}, fakeCx());
  const button = instance.render().childNodes[0];
  button.calls.find(([name]) => name === "on_click")[1][0]();
  assert.deepEqual(state.commands, [["tab.new", { name: "Insights", mod: "insights" }]]);
  assert.equal(state.windowOpen, false, "the toolbar does not open a window");
});

test("toolbar consumes focus and activates Insights with Enter or Space", async () => {
  const state = useHerdr();
  state.spaces = [{ id: "s1", active: true, tabs: [{ id: "t1" }] }];
  state.panes = [{ pane: "p-insights", tab: "t1", mod: "insights", zoomed: false }];
  state.props = { mode: "toolbar" };
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await flush();
  const handle = calls.handles[0];
  assert.equal(handle.focused, false);
  state.nextCommandResolvers.shift()("focus");
  await flush();
  assert.equal(handle.focused, true);

  const root = instance.render();
  const keyHandler = root.calls.find(([name]) => name === "on_key_down")[1][0];
  assert.ok(root.calls.some(([name, args]) => name === "track_focus" && args[0] === handle));
  keyHandler({ key: "enter", modifiers: {} }, fakeCx());
  keyHandler({ key: " ", modifiers: {} }, fakeCx());
  assert.deepEqual(state.commands, [
    ["pane.focus", { pane: "p-insights" }],
    ["pane.focus", { pane: "p-insights" }],
  ]);
  assert.equal(state.windowOpen, false);
  instance.close();
});

test("focus command focuses the dashboard's own key handle", async () => {
  const state = useHerdr();
  const { cx, calls } = liveCx();
  const instance = new Insights();
  state.props = {};
  instance.init({}, cx);
  await flush();
  assert.ok(calls.handles.length >= 1);
  const handle = calls.handles[0];
  assert.equal(handle.focused, false);
  assert.equal(state.nextCommandResolvers.length, 1);
  state.nextCommandResolvers.shift()("focus");
  await flush();
  assert.equal(handle.focused, true);
  instance.close();
});

test("keyboard shortcuts navigate and are ignored while a text field has focus", () => {
  const instance = blankInstance();
  instance.snapshot = savedSnapshot();
  instance.configDraft = structuredClone(instance.snapshot.config);
  instance.showSettings = true;
  instance.ensureSettingsControls();
  const actions = [];
  instance.setPeriod = (period) => actions.push(["period", period]);
  instance.setYear = (delta) => actions.push(["year", delta]);
  instance.refreshAll = () => actions.push(["refresh"]);
  instance.openSettings = () => actions.push(["settings"]);
  const root = instance.render(fakeCx());
  const keyHandler = root.calls.find(([name]) => name === "on_key_down")[1][0];
  const cx = fakeCx();

  keyHandler({ key: "w", modifiers: {} }, cx);
  keyHandler({ key: "m", modifiers: {} }, cx);
  keyHandler({ key: "y", modifiers: {} }, cx);
  keyHandler({ key: "a", modifiers: {} }, cx);
  keyHandler({ key: "[", modifiers: {} }, cx);
  keyHandler({ key: "]", modifiers: {} }, cx);
  keyHandler({ key: "r", modifiers: {} }, cx);
  keyHandler({ key: "s", modifiers: {} }, cx);
  keyHandler({ key: "r", modifiers: { control: true } }, cx);
  assert.deepEqual(actions, [
    ["period", "week"], ["period", "month"], ["period", "year"], ["period", "all"],
    ["year", 1], ["year", -1], ["refresh"], ["settings"],
  ]);

  for (const [label, state] of [["refresh input", instance.refreshInput], ["configuration editor", instance.configEditor]]) {
    actions.length = 0;
    state.focus();
    keyHandler({ key: "r", modifiers: {} }, cx);
    assert.deepEqual(actions, [], `${label} keeps its keys`);
    state.blur();
    keyHandler({ key: "r", modifiers: {} }, cx);
    assert.deepEqual(actions, [["refresh"]], `${label} blur restores shortcuts`);
  }
});

test("source input focus tracks editing and clears when its source is removed", () => {
  const instance = blankInstance();
  const first = { id: "first", adapter: "pi", enabled: true, roots: ["~/first"] };
  const second = { id: "second", adapter: "codex", enabled: true, roots: ["~/second"] };
  instance.ensureSourceInputs({ sources: [first, second] });
  const firstState = instance.sourceInputs.get("first");
  assert.ok(firstState);
  firstState.focus();
  assert.equal(instance.textFocused, true);
  assert.ok(instance.focusedText.has(firstState));
  firstState.blur();
  assert.equal(instance.textFocused, false);
  assert.equal(instance.focusedText.has(firstState), false);
  firstState.focus();
  assert.equal(instance.textFocused, true);
  instance.ensureSourceInputs({ sources: [second] });
  assert.equal(firstState.released, true);
  assert.equal(instance.focusedText.has(firstState), false);
  assert.equal(instance.textFocused, false);
});

test("Settings to Dashboard clears stale text focus through the button and command", async () => {
  const instance = blankInstance();
  instance.snapshot = savedSnapshot();
  instance.configDraft = structuredClone(instance.snapshot.config);
  instance.showSettings = true;
  instance.ensureSettingsControls();
  instance.refreshInput.focus();
  assert.equal(instance.textFocused, true);
  assert.equal(instance.focusedText.size, 1);
  instance.handle.focused = false;
  const root = instance.render(fakeCx());
  const dashboard = findElement(root, (node) => node.calls?.some(
    ([name, args]) => name === "accessibility_label" && args[0] === "Dashboard"));
  assert.ok(dashboard);
  dashboard.calls.find(([name]) => name === "on_click")[1][0]({}, fakeCx());
  assert.equal(instance.showSettings, false);
  assert.equal(instance.textFocused, false);
  assert.equal(instance.focusedText.size, 0);
  assert.equal(instance.handle.focused, true, "the Dashboard button returns focus to the view");

  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  const { cx, calls } = liveCx();
  const live = new Insights();
  live.init({}, cx);
  await flush();
  await flush();
  live.openSettings(cx);
  assert.ok(live.refreshInput);
  live.refreshInput.focus();
  assert.equal(live.textFocused, true);
  state.nextCommandResolvers.shift()("dashboard");
  await flush();
  assert.equal(live.showSettings, false);
  assert.equal(live.textFocused, false);
  assert.equal(live.focusedText.size, 0);
  assert.equal(calls.handles[0].focused, true, "the dashboard command returns focus to the view");
  live.close();
});

test("Escape dismisses an open filter popover before closing the window", () => {
  const state = useHerdr();
  state.checking = true;
  state.props = { overlay: "insights-window" };
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  instance.openFilter = "ins-model-filter";
  instance.openOptions = { truncated: false, options: [] };
  const root = instance.render(cx);
  const keyHandler = root.calls.find(([name]) => name === "on_key_down")[1][0];
  let stopped = false;
  const keyCx = { notify() {}, stop_propagation() { stopped = true; } };
  keyHandler({ key: "escape", modifiers: {} }, keyCx);
  assert.equal(instance.openFilter, null);
  assert.equal(instance.openOptions, null);
  assert.deepEqual(state.closedOverlays, [], "the first Escape only dismisses the popover");
  assert.equal(stopped, true);
  assert.equal(calls.handles[0].focused, true);
  keyHandler({ key: "escape", modifiers: {} }, keyCx);
  assert.deepEqual(state.closedOverlays, ["insights-window"]);
  instance.close();
});

test("closing filter popovers restores focus, ignores stale closes, and roster changes refocus", () => {
  const state = useHerdr();
  const instance = blankInstance();
  const c = ui.tokens({});
  const cx = fakeCx();
  instance.dashboard = { machines: [{ name: null }, { name: "box" }] };
  const machineMenu = () => instance.machineBar(c).childNodes[0];
  const facet = { total: 0, stats: [] };
  const config = { sources: [] };
  const modelMenu = () => instance.filterMenu("model", "Model", "all", facet, config, c, () => {});

  machineMenu().onOpenChange(true, cx);
  assert.equal(instance.openFilter, "ins-machine-filter");
  assert.equal(instance.openOptionIndex, 0);
  modelMenu().onOpenChange(true, cx);
  assert.equal(instance.openFilter, "ins-model-filter");
  machineMenu().onOpenChange(false, cx);
  assert.equal(instance.openFilter, "ins-model-filter", "a stale close cannot clear another open popover");
  instance.handle.focused = false;
  modelMenu().onOpenChange(false, cx);
  assert.equal(instance.openFilter, null);
  assert.equal(instance.openOptions, null);
  assert.equal(instance.handle.focused, true, "closing returns focus to the view");

  machineMenu().onOpenChange(true, cx);
  instance.handle.focused = false;
  machineMenu().onOpenChange(false, cx);
  assert.equal(instance.openFilter, null);
  assert.equal(instance.handle.focused, true, "the machine popover close also restores focus");

  machineMenu().onOpenChange(true, cx);
  assert.equal(instance.openFilter, "ins-machine-filter");
  instance.handle.focused = false;
  state.machines = [{ name: "other" }];
  instance.reconcileMachineRoster(cx);
  assert.equal(instance.openFilter, null);
  assert.equal(instance.handle.focused, true, "a roster change closing the machine filter restores focus");
});

test("opening Settings clears an open filter and returning does not reopen it", () => {
  useHerdr();
  const instance = blankInstance();
  instance.snapshot = savedSnapshot();
  instance.configDraft = structuredClone(instance.snapshot.config);
  instance.openFilter = "ins-model-filter";
  instance.openOptions = { truncated: false, options: [{ value: "all", label: "All models" }] };
  instance.openOptionIndex = 1;
  instance.handle.focused = false;
  const cx = fakeCx();
  instance.handleKey({ key: "s", modifiers: {} }, cx);
  assert.equal(instance.showSettings, true);
  assert.equal(instance.openFilter, null);
  assert.equal(instance.openOptions, null);
  assert.equal(instance.openOptionIndex, 0);
  assert.equal(instance.handle.focused, true);
  instance.leaveSettings(cx);
  assert.equal(instance.openFilter, null);
  assert.equal(instance.openOptions, null);
});

test("s shortcut does not open Settings before the first snapshot loads", () => {
  const instance = blankInstance();
  instance.snapshot = null;
  const opened = [];
  instance.openSettings = (cx) => opened.push(cx);
  const root = instance.render(fakeCx());
  const keyHandler = root.calls.find(([name]) => name === "on_key_down")[1][0];
  const cx = fakeCx();
  keyHandler({ key: "s", modifiers: {} }, cx);
  assert.deepEqual(opened, [], "no snapshot yet, so Settings stays closed");
  instance.snapshot = savedSnapshot();
  keyHandler({ key: "s", modifiers: {} }, cx);
  assert.equal(opened.length, 1, "once a snapshot exists, s opens Settings");
});

test("Escape and the close control close a window overlay and its controls stop drag", () => {
  const state = useHerdr();
  state.checking = true;
  state.props = { overlay: "insights-window" };
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  const root = instance.render(cx);
  assert.equal(calls.handles[0].focused, true, "the window can take keys when it opens");

  const keyHandler = root.calls.find(([name]) => name === "on_key_down")[1][0];
  let stopped = false;
  keyHandler({ key: "escape", modifiers: {} }, { notify() {}, stop_propagation() { stopped = true; } });
  assert.deepEqual(state.closedOverlays, ["insights-window"]);
  assert.equal(stopped, true);

  const close = findElement(root, (node) => node.calls?.some(
    ([name, args]) => name === "accessibility_label" && args[0] === "Close"));
  assert.ok(close, "window mode offers a Close control");
  close.calls.find(([name]) => name === "on_click")[1][0]({}, fakeCx());
  assert.deepEqual(state.closedOverlays, ["insights-window", "insights-window"]);

  assert.ok(findElement(root, (node) => node.calls?.some(([name, args]) => name === "id" && args[0] === "insights-body")
    && node.calls?.some(([name]) => name === "overflow_y_scrollbar")
    && node.calls?.some(([name]) => name === "on_mouse_down")), "the window's scroll area has a stable id and stops drag presses");
  const refresh = findElement(root, (node) => node.calls?.some(
    ([name, args]) => name === "accessibility_label" && args[0] === "↻ Refresh"));
  assert.ok(refresh?.calls.some(([name]) => name === "on_mouse_down"), "window buttons stop drag presses");
  instance.close();
});

test("palette entries open Insights in a tab by default and a window as opt-in", async () => {
  const mod = JSON.parse(await readFile(new URL("../../herdr-insights/mods/insights/mod.json", import.meta.url), "utf8"));
  assert.deepEqual(mod.palette, [
    {
      title: "Insights",
      command: "tab.new",
      args: { name: "Insights", mod: "insights" },
      words: "usage tokens cost",
    },
    {
      title: "Insights in a window",
      command: "mod.open",
      args: { name: "insights" },
      words: "usage tokens cost window",
    },
  ]);
  assert.equal(mod.palette.some((entry) => entry.title === "Insights in a tab"), false);
  assert.equal(mod.overlay.key, "insights");
  assert.equal(mod.overlay.keep, false, "a window left open does not reopen on every Herdr start");
  const state = useHerdr();
  state.herdr.run(mod.palette[0].command, mod.palette[0].args);
  assert.deepEqual(state.commands, [["tab.new", { name: "Insights", mod: "insights" }]]);
  state.commands.length = 0;
  state.herdr.run(mod.palette[1].command, mod.palette[1].args);
  assert.equal(state.windowOpen, true);
  state.herdr.run(mod.palette[1].command, mod.palette[1].args);
  assert.equal(state.windowOpen, false);
});

test("keys.json suggests opening an Insights tab", async () => {
  const keys = JSON.parse(await readFile(new URL("../../herdr-insights/keys.json", import.meta.url), "utf8"));
  assert.deepEqual(keys.global["ctrl-shift-i"], {
    command: "tab.new",
    args: { name: "Insights", mod: "insights" },
  });
  const state = useHerdr();
  const action = keys.global["ctrl-shift-i"];
  state.herdr.run(action.command, action.args);
  assert.deepEqual(state.commands, [["tab.new", { name: "Insights", mod: "insights" }]]);
});

test("init reads the runtime config once and waits before the first snapshot", async () => {
  let finishRead;
  const pendingRead = new Promise((resolve) => { finishRead = resolve; });
  const state = useHerdr({ readTextFile: () => pendingRead });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);

  await flush();
  assert.deepEqual(state.runtimeReads, ["/app/mods/insights/runtime.json"]);
  assert.equal(state.execCalls.length, 0, "no collector may start before runtime.json resolves");
  assert.equal(calls.timers.length, 0, "no poll may start before runtime.json resolves");

  instance.refresh(cx);
  await flush();
  assert.equal(state.execCalls.length, 0, "a manual refresh must also wait for runtime resolution");

  finishRead(null);
  await flush();
  await flush();
  assert.equal(state.execCalls.length, 1);
  assert.equal(state.execCalls[0].command, "node");
  assert.equal(state.execCalls[0].args[1], "snapshot");
  assert.equal(calls.timers.length, 2, "the refresh interval plus the scan progress poll");

  instance.refresh(cx);
  await flush();
  await flush();
  assert.equal(state.runtimeReads.length, 1, "refresh must not reread runtime.json");
  assert.equal(state.execCalls.length, 2);
  assert.equal(state.execCalls[1].command, "node");
  instance.close();
});

test("snapshot and configure both launch the installed Node executable", async () => {
  const node = "/opt/homebrew/opt/node@24/bin/node";
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node }) });
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);

  await flush();
  await flush();
  await flush();
  assert.equal(state.execCalls.length, 1);

  instance.saveConfig(cx);
  await flush();
  await flush();
  await flush();
  assert.deepEqual(state.execCalls.map((call) => call.command), [node, node]);
  assert.equal(state.execCalls[0].args[1], "snapshot");
  assert.equal(state.execCalls[1].args[1], "configure");
  instance.close();
});

test("invalid runtime config fails clearly without launching the collector", async () => {
  const cases = [
    ['{"node":"https://example.test/node"}', /URL/],
    ['{"node":"/usr/local/bin/node\\u0000"}', /control/],
    ['{"node":"   "}', /empty/],
    ["[]", /JSON object/],
    ['{"node":123}', /node string/],
    ["not json", /not valid JSON/],
  ];

  for (const [raw, reason] of cases) {
    const state = useHerdr({ readTextFile: () => raw });
    const { cx, calls } = liveCx();
    const instance = new Insights();
    instance.init({}, cx);

    await flush();
    await flush();
    assert.equal(state.execCalls.length, 0, raw);
    assert.equal(instance.nodeBinary, null, raw);
    assert.equal(instance.runtimeReady, true, raw);
    assert.match(instance.error, /runtime\.json/, raw);
    assert.match(instance.error, reason, raw);
    assert.equal(calls.timers.length, 0, raw);
    instance.close();
  }
});

test("refresh and configure never launch overlapping presenter commands", async () => {
  const pending = [];
  const state = useHerdr({ execResult: (_node, args) => {
    const reply = Promise.withResolvers();
    pending.push(() => reply.resolve({
      code: 0, stdout: JSON.stringify(presentationFor(savedSnapshot(), optionArgument(args), args[1])), stderr: "",
    }));
    return reply.promise;
  } });
  const { cx } = liveCx();
  const instance = new Insights();
  const commands = () => state.execCalls.map(({ args }) => args[1]);
  try {
    instance.init({}, cx);
    await flush();
    assert.deepEqual(commands(), ["snapshot"]);

    instance.refresh(cx);
    instance.saveConfig(cx);
    await flush();
    assert.deepEqual(commands(), ["snapshot"], "neither command starts during a snapshot");

    pending.shift()();
    await flush();
    instance.saveConfig(cx);
    await flush();
    assert.deepEqual(commands(), ["snapshot", "configure"]);

    instance.refresh(cx);
    instance.saveConfig(cx);
    await flush();
    assert.deepEqual(commands(), ["snapshot", "configure"], "neither command starts during configure");

    pending.shift()();
    await flush();
    instance.refresh(cx);
    await flush();
    assert.deepEqual(commands(), ["snapshot", "configure", "snapshot"]);
  } finally {
    instance.close();
  }
});

test("heatmap month labels keep their spans while partial labels cannot wrap", () => {
  const instance = blankInstance();
  const heatmap = buildHeatmap([], { endDay: "2024-01-28", weeks: 53, weekStartsOn: 0 });

  const totals = {
    total: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0,
    sessions: 0, messages: 0, longestTaskMs: 0,
  };
  const card = instance.heatmapCard(
    { background: "#101010" },
    { palette: "blue", includeCache: true },
    heatmap,
    heatmap.range.dataEnd,
    0,
    totals,
    null,
  );
  const grid = card.childNodes[1].childNodes[0];
  const [partial, february] = grid.childNodes[0].childNodes.slice(1);
  assert.deepEqual(partial.childNodes, [], "a one-week partial month has no label to wrap");
  assert.deepEqual(february.childNodes, ["Feb"]);
  assert.equal(february.style.whitespace, "nowrap");
  assert.equal(february.style.width, 4 * partial.style.width, "February spans four weeks");
});

test("heatmap fits the pane at zoom and keeps the current week visible", () => {
  const instance = blankInstance();
  const heatmap = buildHeatmap([], { endDay: "2024-01-27", weeks: 53, weekStartsOn: 0 });
  const c = ui.tokens({});
  const cx = fakeCx();
  const render = () => instance.heatmapCard(c, {}, heatmap, "2024-01-27");
  const resize = (element, width) => {
    element.calls.find(([name]) => name === "on_size_change")[1][0]({ width, height: 450 }, cx);
  };
  const cells = (card) => {
    const dates = [];
    findElement(card, (node) => {
      const id = node.calls?.find(([name]) => name === "id")?.[1][0];
      if (typeof id === "string" && id.startsWith("ins-cell-")) dates.push(id.slice(9));
      return false;
    });
    return dates;
  };

  globalThis.__insightsTestSettings = { zoom: 0.9 };
  try {
    resize(instance.render(cx), 810);
    assert.equal(cells(render()).length, 53 * 7, "the wide pane holds all weeks");
    resize(instance.render(cx), 445);
    const narrow = cells(render());
    // About 367 drawn pixels after padding and the weekday gutter, 13 px per week.
    assert.equal(narrow.length, 28 * 7);
    assert.equal(narrow.at(-1), "2024-01-27");

    globalThis.__insightsTestSettings = { zoom: 0.8 };
    const legend = findElement(render(), (node) => node.calls?.some(([name]) => name === "on_size_change"));
    resize(legend, 590);
    const measured = cells(render());
    assert.equal(measured.length, 47 * 7, "the measured width takes precedence over the pane estimate");
    assert.equal(measured.at(-1), "2024-01-27");
  } finally {
    delete globalThis.__insightsTestSettings;
  }
});

test("the leaderboard shows the model logo, then provider logo, then an initial", async () => {
  const instance = blankInstance();
  const c = ui.tokens({});
  for (const [model, provider, logo] of [
    ["deepseek-v4.1-flash", "openai", "deepseek"],
    ["xai.grok-4.6", "openrouter", "xai"],
    ["claude-opus-5", "openrouter", "anthropic"],
    ["gpt-6.1", "openrouter", "openai"],
    ["ollama/qwen2.5", "ollama", "ollama"],
    ["ollama/mistral", "ollama", "mistralai"],
    ["ollama/llama3", "ollama", "meta"],
    ["codellama:7b", "unknown", "meta"],
    ["tinyllama", "unknown", "meta"],
    ["custom-model", "openai", "openai"],
    ["custom-model", "amazon-bedrock", "amazonaws"],
    ["custom-model", "bedrock-mantle", "amazonaws"],
    ["custom-model", "opencode-go", "opencode"],
    ["custom-model", "xai", "xai"],
    ["custom-model", "deepseek", "deepseek"],
    ["moonshot-kimi", "moonshot", null],
  ]) {
    const leaders = analytics.leaderboard([{ model, provider, tokens: { input: 10 } }], null);
    const card = instance.leaderboardCard(c, leaders, { label: "All time" });
    const row = renderVirtualRow(card, "ins-leaders-left");
    const icon = findElement(row, (node) => node.calls?.some(([name]) => name === "asset"));
    if (logo) {
      const [asset] = icon.calls.find(([name]) => name === "asset")[1];
      assert.equal(asset.split("/").at(-1), `${logo}.svg`, `${model} / ${provider}`);
      assert.match(await readFile(new URL(`../../herdr-insights/${asset}`, import.meta.url), "utf8"), /<svg\b/);
    } else {
      assert.equal(icon, null);
      assert.ok(findElement(row, (node) => node.childNodes?.includes("M")), "unknown branding uses one initial");
    }
  }
});

test("model usage leaderboard is models-only with ranked change rows", () => {
  const instance = blankInstance();
  const c = ui.tokens({
    background: "#101010",
    surface: "#181818",
    border: "#333333",
    foreground: "#f5f5f5",
    muted: "#9a9a9a",
    dim: "#707070",
    accent: "#5aa7ff",
  });
  const rows = [
    { day: "2024-01-10", model: "model-a", provider: "p-one", tokens: { input: 100, output: 50 } },
    { day: "2024-01-10", model: "model-b", provider: "p-two", tokens: { input: 40, output: 10 } },
  ];
  const leaders = analytics.leaderboard(rows, null, { groupBy: "model", includeCache: true });
  const card = instance.leaderboardCard(c, leaders, { label: "All time" });
  const firstRow = renderVirtualRow(card, "ins-leaders-left", 0);

  assert.deepEqual(firstRow.childNodes[0].childNodes, ["1."]);
  const nameColumn = firstRow.childNodes[2];
  assert.deepEqual(nameColumn.childNodes[0].childNodes, ["model-a"]);
  assert.deepEqual(nameColumn.childNodes[1].childNodes, ["by p-one"]);
  const valueColumn = firstRow.childNodes[3];
  assert.deepEqual(valueColumn.childNodes[0].childNodes, ["150 tokens"]);
  assert.deepEqual(valueColumn.childNodes[1].childNodes, ["—"], "no previous period shows a dash");
});

test("model usage wraps into columns instead of switching on a pane width", () => {
  const instance = blankInstance();
  const c = ui.tokens({
    background: "#101010",
    surface: "#181818",
    border: "#333333",
    foreground: "#f5f5f5",
    muted: "#9a9a9a",
    dim: "#707070",
    accent: "#5aa7ff",
  });
  const rows = Array.from({ length: 10 }, (_, index) => ({
    day: "2024-01-10",
    model: `model-${index}`,
    provider: "p-one",
    tokens: { input: 100 - index, output: 10 },
  }));
  const leaders = analytics.leaderboard(rows, null, { groupBy: "model", includeCache: true });

  const card = instance.leaderboardCard(c, leaders, { label: "All time" });
  const grid = card.childNodes[1];
  assert.equal(grid.style.flexWrap, "wrap", "columns wrap instead of using a width breakpoint");
  assert.deepEqual(
    ["ins-leaders-left", "ins-leaders-right"].map((id) => virtualList(card, id)._virtualList.item_count),
    [5, 5],
  );
  for (const column of grid.childNodes) {
    assert.equal(column.style.flexBasis, 300, "preferred width controls wrapping");
    assert.equal(column.style.flexGrow, 1, "columns share remaining space");
    assert.equal(column.style.minWidth, 0, "a column can shrink below its basis in narrow split panes");
  }

  const single = analytics.leaderboard(rows.slice(0, 1), null, { groupBy: "model", includeCache: true });
  const singleCard = instance.leaderboardCard(c, single, { label: "All time" });
  const singleGrid = singleCard.childNodes[1];
  assert.equal(singleGrid.childNodes.length, 1, "an empty second column is not rendered");
  assert.equal(virtualList(singleCard, "ins-leaders-left")._virtualList.item_count, 1);
});

test("long leaderboard lists render rows through v_virtual_list", () => {
  const instance = blankInstance();
  const c = ui.tokens({});
  const rows = Array.from({ length: 60 }, (_, index) => ({
    day: "2024-01-10",
    model: `model-${String(index).padStart(2, "0")}`,
    provider: "p-one",
    tokens: { input: 1000 - index },
  }));
  const leaders = analytics.leaderboard(rows, null, { groupBy: "model", includeCache: true, limit: 0 });
  const card = instance.leaderboardCard(c, leaders, { label: "All time" });
  const left = virtualList(card, "ins-leaders-left");
  const right = virtualList(card, "ins-leaders-right");
  assert.ok(left && right);
  assert.equal(left._virtualList.item_count, 30);
  assert.equal(right._virtualList.item_count, 30);
  assert.equal(left._virtualList.item_sizes, 42);
  assert.ok(visibleText(card).every((text) => !text.startsWith("model-")), "rows are deferred until the list asks for them");
  const visible = renderVirtualList(left, 0, 3);
  assert.equal(visible.length, 3);
  assert.deepEqual(visible.map((row) => visibleText(row).find((text) => text.startsWith("model-"))),
    ["model-00", "model-01", "model-02"]);
});

test("long filter option breakdowns use v_virtual_list", () => {
  const instance = blankInstance();
  const c = ui.tokens({});
  const options = {
    truncated: true,
    options: Array.from({ length: 60 }, (_, index) => ({
      value: index === 0 ? "all" : `model-${index}`,
      label: index === 0 ? "All models" : `model-${index}`,
      meta: "1K",
      tooltip: "1,000 tokens",
    })),
  };
  const picked = [];
  const content = instance.filterMenuContent("model", "all", options, c, (value) => picked.push(value));
  const list = virtualList(content, "ins-model-filter-list");
  assert.ok(list);
  assert.equal(list._virtualList.item_count, 60);
  assert.equal(list._virtualList.item_sizes, 30);
  assert.ok(visibleText(content).every((text) => !text.startsWith("model-")), "options wait for the visible range");
  const rows = renderVirtualList(list, 0, 3);
  assert.equal(rows.length, 3);
  assert.ok(visibleText(rows).includes("model-1"));
  const click = list.calls.find(([name]) => name === "on_item_click")[1][0];
  click(list._virtualList.get_key(2), fakeCx());
  assert.deepEqual(picked, ["model-2"]);
  assert.equal(instance.openFilter, null);
});

test("filter options support keyboard activation with unique virtual keys", () => {
  const instance = blankInstance();
  const c = ui.tokens({});
  const options = {
    truncated: false,
    options: [
      { value: "all", label: "All models", meta: "2K" },
      { value: "all", label: "Real all value", meta: "1K" },
      { value: "model-1", label: "model-1", meta: "1K" },
    ],
  };
  const picked = [];
  const content = instance.filterMenuContent("model", "all", options, c, (value) => picked.push(value));
  const list = virtualList(content, "ins-model-filter-list");
  assert.ok(list);
  assert.equal(list._virtualList.get_key(0), "__all__");
  assert.equal(list._virtualList.get_key(1), "value:all");
  assert.notEqual(list._virtualList.get_key(0), list._virtualList.get_key(1));
  const body = findElement(content, (node) => node.calls?.some(([name]) => name === "track_focus")
    && node.calls?.some(([name]) => name === "on_key_down"));
  assert.ok(body, "the list container tracks focus and keyboard handling outside rows");
  assert.ok(body.calls.some(([name, args]) => name === "track_focus" && args[0] === instance.filterHandles.get("model")));
  const keyHandler = body.calls.find(([name]) => name === "on_key_down")[1][0];
  const cx = fakeCx();
  instance.openFilter = "ins-model-filter";
  instance.openOptionIndex = 0;
  keyHandler({ key: "down", modifiers: {} }, cx);
  assert.equal(instance.openOptionIndex, 1);
  keyHandler({ key: "up", modifiers: {} }, cx);
  assert.equal(instance.openOptionIndex, 0);
  keyHandler({ key: "down", modifiers: {} }, cx);
  keyHandler({ key: "enter", modifiers: {} }, cx);
  assert.deepEqual(picked, ["all"]);
  assert.equal(instance.openFilter, null);
  assert.equal(instance.handle.focused, true, "activation returns focus to the view handle");
  instance.openFilter = "ins-model-filter";
  instance.openOptionIndex = 2;
  keyHandler({ key: " ", modifiers: {} }, cx);
  assert.deepEqual(picked, ["all", "model-1"]);
  instance.openOptionIndex = 2;
  list.calls.find(([name]) => name === "on_item_click")[1][0](list._virtualList.get_key(2), cx);
  assert.deepEqual(picked, ["all", "model-1", "model-1"]);
});

test("filter keyboard navigation scrolls long lists, wraps, and reveals the selection on reopen", () => {
  const instance = blankInstance();
  const c = ui.tokens({});
  const cx = fakeCx();
  instance.machineFilter = "all";
  instance.dashboard = {
    machines: [
      { name: null },
      ...Array.from({ length: 30 }, (_, index) => ({ name: `remote-${String(index).padStart(2, "0")}` })),
    ],
  };
  const scroll = instance.filterScroll.get("machine");
  const menu = () => instance.machineBar(c).childNodes[0];
  menu().onOpenChange(true, cx);
  assert.equal(instance.openFilter, "ins-machine-filter");
  assert.equal(instance.openOptionIndex, 0);
  assert.equal(scroll.calls.length, 0, "opening queues its reveal until the list is attached");
  const content = menu().contentEl;
  const list = virtualList(content, "ins-machine-filter-list");
  assert.ok(list);
  assert.ok(list.calls.some(([name, args]) => name === "track_scroll" && args[0] === scroll),
    "the virtual list is attached to the per-filter scroll handle");
  assert.equal(scroll.calls.at(-1)[0], 0, "attaching the list consumes the open reveal");
  const afterOpen = scroll.calls.length;
  menu();
  menu();
  assert.equal(scroll.calls.length, afterOpen, "plain re-renders issue no scroll request");
  const body = findElement(content, (node) => node.calls?.some(([name]) => name === "track_focus")
    && node.calls?.some(([name]) => name === "on_key_down"));
  assert.ok(body);
  const keyHandler = body.calls.find(([name]) => name === "on_key_down")[1][0];

  instance.openOptionIndex = 9;
  keyHandler({ key: "down", modifiers: {} }, cx);
  assert.equal(instance.openOptionIndex, 10, "Down moves past the tenth option");
  assert.equal(scroll.calls.length, afterOpen, "the arrow key queues one reveal");
  menu();
  assert.equal(scroll.calls.length, afterOpen + 1, "the next render consumes the arrow reveal");
  assert.equal(scroll.calls.at(-1)[0], 10, "the eleventh option is revealed");
  menu();
  assert.equal(scroll.calls.length, afterOpen + 1, "another unchanged render adds no request");

  instance.openOptionIndex = 0;
  keyHandler({ key: "up", modifiers: {} }, cx);
  assert.equal(instance.openOptionIndex, instance.openOptions.options.length - 1, "Up wraps to the last option");
  menu();
  assert.equal(scroll.calls.at(-1)[0], instance.openOptionIndex, "the wrapped option is revealed");

  instance.openFilter = null;
  instance.openOptions = null;
  instance.openOptionIndex = 0;
  instance.pendingFilterReveal = null;
  scroll.calls.length = 0;
  instance.machineFilter = "remote-20";
  menu().onOpenChange(true, cx);
  assert.equal(instance.openOptionIndex, 22, "reopening selects the configured off-screen option");
  assert.equal(scroll.calls.length, 0, "reopening queues its reveal");
  menu();
  assert.equal(scroll.calls.at(-1)[0], 22, "reopening reveals the off-screen selection once attached");
  assert.equal(scroll.calls.length, 1, "the reopen reveal is one-shot");
});

test("filter rows with two-line detail reserve taller virtual slots", () => {
  const instance = blankInstance();
  const c = ui.tokens({});
  const options = {
    truncated: false,
    options: [
      { value: "all", label: "All machines", meta: "0" },
      { value: "box", label: "box", detail: "Syncing…", meta: "1" },
    ],
  };
  const content = instance.filterMenuContent("machine", "all", options, c, () => {});
  const list = virtualList(content, "ins-machine-filter-list");
  assert.ok(list);
  assert.equal(list._virtualList.item_sizes, 40);
  const rows = renderVirtualList(list, 0, 2);
  assert.ok(findElement(rows[1], (node) => node.calls?.some(([name, args]) => name === "h" && args[0] === 38)),
    "the detail row button uses the taller slot height");
});

test("settings scan status source lists use v_virtual_list", () => {
  const instance = blankInstance();
  const c = ui.tokens({});
  const config = {
    sources: Array.from({ length: 24 }, (_, index) => ({
      id: `source-${index}`,
      label: `Source ${index}`,
      adapter: "pi",
      enabled: true,
      roots: ["~/sessions"],
    })),
  };
  const card = instance.statusCard(c, savedSnapshot(), config);
  const list = virtualList(card, "ins-status-sources");
  assert.ok(list);
  assert.equal(list._virtualList.item_count, 24);
  assert.equal(list._virtualList.item_sizes, 36);
  const rows = renderVirtualList(list, 0, 2);
  assert.equal(rows.length, 2);
  assert.ok(visibleText(rows).includes("Source 0"));
  assert.ok(visibleText(rows).includes("Source 1"));
  assert.ok(visibleText(card).every((text) => !text.startsWith("Source ")), "source rows are built on demand");
});

test("the loading view shows live scan progress and its current file", () => {

  const instance = blankInstance();
  instance.loading = true;
  instance.scanProgress = { processed: 42, total: 1183, file: "/home/u/.codex/sessions/a.jsonl" };
  const c = ui.tokens({
    background: "#101010",
    surface: "#181818",
    border: "#333333",
    foreground: "#f5f5f5",
    muted: "#9a9a9a",
    dim: "#707070",
    accent: "#5aa7ff",
  });
  const card = instance.initialState(c);
  assert.deepEqual(card.childNodes[1].childNodes, ["Scanning 42 of 1,183 files"]);
  assert.deepEqual(card.childNodes[2].childNodes, ["/home/u/.codex/sessions/a.jsonl"]);

});

test("model chart card renders stacked weekly bars, axis labels and a legend", () => {
  const instance = blankInstance();
  const c = ui.tokens({
    background: "#101010",
    surface: "#181818",
    border: "#333333",
    foreground: "#f5f5f5",
    muted: "#9a9a9a",
    dim: "#707070",
    accent: "#5aa7ff",
  });
  const rows = [
    { day: "2024-01-02", model: "model-a", tokens: { input: 100, output: 0 } },
    { day: "2024-01-09", model: "model-b", tokens: { input: 300, output: 0 } },
    { day: "2024-01-09", model: "model-a", tokens: { input: 100, output: 0 } },
  ];
  const series = analytics.buildModelSeries(rows, { endDay: "2024-01-14", weeks: 4, weekStartsOn: 0 });
  const card = instance.modelChartCard(c, series);
  const labels = visibleText(card);
  for (const label of ["Top models", "400", "200", "0", "Jan 7", "model-a", "model-b"]) {
    assert.ok(labels.includes(label), `expected to see ${label}`);
  }
  const chart = card.childNodes[1];
  const barsRow = chart.childNodes[0].childNodes[1];
  assert.equal(barsRow.childNodes.length, 4, "one column per week");
  const tallest = barsRow.childNodes[2];
  assert.equal(tallest.childNodes.length, 1, "active week has a stacked column");
  assert.equal(tallest.childNodes[0].childNodes.length, 2, "two models stack in one week");
  const legend = chart.childNodes[2];
  assert.deepEqual(visibleText(legend), ["model-b", "model-a"]);
});

test("the token detail reports cache hits as a share of input-side tokens", () => {
  const instance = blankInstance();
  const c = ui.tokens({});
  const heatmap = buildHeatmap([], { endDay: "2024-01-20", weeks: 3, weekStartsOn: 0 });
  const base = { total: 0, output: 300, reasoning: 200, cacheWrite: 1000 };
  const detail = instance.tokenDetailCard(c, heatmap, "2024-01-10", "2024-01-20",
    { ...base, input: 0, cacheRead: 0 }, null,
    { ...base, input: 100, cacheRead: 900 }, { name: "model-a", sublabel: "provider-a" });
  const labels = visibleText(detail);
  for (const label of ["ALL TIME", "INPUT", "OUTPUT", "CACHE HIT RATE", "TOP MODEL", "model-a", "90%", "—"]) {
    assert.ok(labels.includes(label), `expected to see ${label}`);
  }
  assert.ok(findElement(detail, (node) => node.calls?.some(([name, args]) =>
    name === "tooltip" && args[0] === "900 cache reads of 1,000 input-side tokens")));
});

test("initial async snapshot publishes the dashboard before settings host controls exist", async () => {
  globalThis.__insightsTestHostCalls = { inputStates: 0, editorStates: 0 };
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  const { cx } = liveCx();
  const instance = new Insights();
  const notifications = [];
  const notify = cx.notify.bind(cx);
  cx.notify = () => {
    notifications.push({ dashboard: instance.dashboard?.period ?? null, loading: instance.loading });
    notify();
  };
  instance.init({}, cx);

  await flush();

  assert.equal(state.execCalls.length, 1);
  assert.deepEqual(notifications.at(-1), { dashboard: "week", loading: false });
  assert.deepEqual(globalThis.__insightsTestHostCalls, { inputStates: 0, editorStates: 0 });

  instance.openSettings(cx);
  assert.deepEqual(globalThis.__insightsTestHostCalls, { inputStates: 2, editorStates: 1 });
  assert.equal(instance.refreshInput.value(), "60");
  assert.equal(instance.sourceInputs.get("saved").value(), "~/saved");
  assert.match(instance.configEditor.value(), /"refreshSeconds": 60/);
  instance.close();
});

test("changing the refresh interval submits the original profile and multi-root mapping", async () => {
  const saved = savedSnapshot();
  const profile = { name: "Legacy Name", handle: "legacy", avatar: "mods/insights/legacy.png" };
  const mapping = { session: "session.id", timestamp: "ts", usage: { input: "usage.input" } };
  const roots = ["~/.codex/sessions", "~/.codex/archived_sessions"];
  saved.config.profile = profile;
  saved.config.sources = [{ id: "codex", label: "Codex", adapter: "codex", enabled: true, roots, mapping }];
  const state = useHerdr({ execResult: (_node, args) => ({
    code: 0, stdout: JSON.stringify(presentationFor(saved, optionArgument(args), args[1])), stderr: "",
  }) });
  const { cx } = liveCx();
  const instance = new Insights();
  try {
    instance.init({}, cx);
    await flush();
    instance.openSettings(cx);
    assert.equal(instance.sourceInputs.get("codex").value(), "~/.codex/sessions, ~/.codex/archived_sessions");
    editInput(instance.refreshInput, "120");
    instance.saveConfig(cx);
    await flush();
    const { args } = state.execCalls.find((call) => call.args[1] === "configure");
    const config = configArgument(args);
    assert.equal(config.refreshSeconds, 120);
    assert.deepEqual(config.profile, profile);
    assert.deepEqual(config.sources[0].roots, roots);
    assert.deepEqual(config.sources[0].mapping, mapping);
  } finally {
    instance.close();
  }
});

test("background snapshots leave closed settings drafts and host inputs untouched", async () => {
  const draft = configDraft();
  const customState = {
    value: "~/custom",
    released: false,
    writes: 0,
    set_value(value) { this.writes += 1; this.value = String(value); },
    release() { this.released = true; },
    on() {},
  };
  const instance = blankInstance();
  Object.assign(instance, {
    showSettings: false,
    configDirty: true,
    editorDirty: false,
    rootsDirty: false,
    refreshDirty: false,
    configDraft: draft,
    sourceInputs: new Map([["custom", customState]]),
    refreshInput: { writes: 0, set_value() { this.writes += 1; }, value: () => "120" },
    configEditor: { writes: 0, value: () => JSON.stringify(draft), set_value() { this.writes += 1; }, on() {} },
  });

  instance.applySnapshot(presentationFor(savedSnapshot(), instance.dashboardOptions()), fakeCx());
  assert.equal(instance.sourceInputs.has("custom"), true);
  assert.equal(instance.sourceInputs.has("saved"), false);
  assert.equal(instance.sourceInputs.get("custom"), customState);
  assert.equal(customState.released, false);
  assert.equal(customState.writes, 0);
  assert.deepEqual(instance.configDraft.sources[0].mapping, { input: "usage.input" });
  assert.deepEqual(instance.configDraft.sources[0].extra, { keep: true });
  assert.deepEqual(instance.configDraft.customTopLevel, { keep: true });
  assert.equal(instance.refreshInput.writes, 0);
  assert.equal(instance.configEditor.writes, 0);

  const editorInstance = blankInstance();
  const savedState = {
    value: "~/saved",
    released: false,
    writes: 0,
    set_value(value) { this.writes += 1; this.value = String(value); },
    release() { this.released = true; },
    on() {},
  };
  Object.assign(editorInstance, {
    showSettings: false,
    configDirty: false,
    editorDirty: true,
    rootsDirty: false,
    refreshDirty: false,
    configDraft: JSON.parse(JSON.stringify(savedSnapshot().config)),
    sourceInputs: new Map([["saved", savedState]]),
    refreshInput: { writes: 0, set_value() { this.writes += 1; }, value: () => "60" },
    configEditor: { writes: 0, value: () => JSON.stringify(draft), set_value() { this.writes += 1; }, on() {} },
  });

  editorInstance.applySnapshot(presentationFor(savedSnapshot(), editorInstance.dashboardOptions()), fakeCx());
  assert.equal(editorInstance.sourceInputs.has("saved"), true);
  assert.equal(savedState.released, false);
  assert.equal(savedState.writes, 0);
  assert.equal(editorInstance.configEditor.value(), JSON.stringify(draft));
  assert.equal(editorInstance.configEditor.writes, 0);

  // Reopening Settings after a closed background refresh must reuse the dirty draft.
  instance.showSettings = true;
  const { cx } = liveCx();
  instance.applySnapshot(presentationFor(savedSnapshot(), instance.dashboardOptions()), cx);
  await flush();
  await flush();
  assert.equal(instance.sourceInputs.get("custom"), customState);
  assert.equal(customState.released, false);
  assert.deepEqual(instance.configDraft.sources[0].mapping, { input: "usage.input" });
  assert.equal(instance.configEditor.writes, 0);
});

test("async presentation refresh clears busy state and exposes a finite error", async () => {
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: () => ({ code: 1, stdout: "", stderr: "scan failed" }),
  });
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);

  await flush();
  await flush();
  await flush();
  assert.equal(state.execCalls.length, 1);
  assert.equal(instance.loading, false);
  assert.equal(instance.busy(), false);
  assert.match(instance.error, /scan failed/);
  assert.equal(instance.snapshot, null);
  instance.close();
});

test("filter changes coalesce while a presentation prepare is in flight", async () => {
  const { todayKey } = analytics;
  const today = todayKey();
  const snapshot = savedSnapshot();
  snapshot.generatedAt = `${today}T12:00:00Z`;
  snapshot.lastScanAt = snapshot.generatedAt;
  snapshot.rows = [{
    day: today,
    session: "session-a",
    harness: "saved",
    provider: "provider",
    model: "model",
    project: "/tmp/project",
    tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 120 },
    messages: 1,
    activeMs: 1000,
    longestTaskMs: 1000,
  }];
  const pending = [];
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (command, args) => {
      if (args[1] === "prepare") {
        return new Promise((resolve) => {
          pending.push({ options: optionArgument(args), resolve });
        });
      }
      return { code: 0, stdout: JSON.stringify(presentationFor(snapshot, optionArgument(args), args[1])), stderr: "" };
    },
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);

  await flush();
  await flush();
  assert.equal(state.execCalls.length, 1);
  assert.equal(instance.dashboard?.period, "week");
  assert.equal(instance.loading, false);

  instance.setPeriod("week", cx);
  await calls.runAfter();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].options.period, "week");

  instance.setPeriod("month", cx);
  const first = pending.shift();
  first.resolve({ code: 0, stdout: JSON.stringify(presentationFor(snapshot, first.options, "prepare")), stderr: "" });
  await flush();
  await flush();
  assert.equal(instance.dashboard?.period, "week", "a stale prepare must never replace the current filter result");
  assert.equal(calls.after.filter((timer) => !timer.cancelled).length, 1, "the latest filter is prepared next");

  await calls.runAfter();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].options.period, "month");
  const latest = pending.shift();
  latest.resolve({ code: 0, stdout: JSON.stringify(presentationFor(snapshot, latest.options, "prepare")), stderr: "" });
  await flush();
  await flush();

  assert.equal(instance.dashboard?.period, "month");
  assert.equal(instance.dashboardError, null);
  instance.close();
});

test("a failed prepare leaves the old dashboard and a retryable error", async () => {
  const { todayKey } = analytics;
  const snapshot = savedSnapshot();
  snapshot.generatedAt = `${todayKey()}T12:00:00Z`;
  snapshot.lastScanAt = snapshot.generatedAt;
  let failPrepare = true;
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (command, args) => {
      if (args[1] === "prepare" && failPrepare) {
        return { code: 1, stdout: "", stderr: "prepare failed" };
      }
      return { code: 0, stdout: JSON.stringify(presentationFor(snapshot, optionArgument(args), args[1])), stderr: "" };
    },
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);

  await flush();
  await flush();
  assert.equal(state.execCalls.length, 1);

  instance.setPeriod("week", cx);
  await calls.runAfter();
  await flush();
  await flush();
  assert.match(instance.dashboardError, /prepare failed/);
  assert.equal(instance.dashboard?.period, "week");

  failPrepare = false;
  instance.scheduleDashboard(cx, { force: true });
  await calls.runAfter();
  await flush();
  await flush();
  assert.equal(instance.dashboardError, null);
  assert.equal(instance.dashboard?.period, "week");
  instance.close();
});

test("partial scan continuation reschedules while busy and stops on close", async () => {
  const { cx, calls } = liveCx();
  const instance = blankInstance();
  instance.sourceInputs = new Map();
  instance.refreshInput = null;
  instance.configEditor = null;
  const refreshes = [];
  instance.refresh = (timerCx) => refreshes.push(timerCx);
  instance.snapshot = { ...savedSnapshot(), scan: { status: "partial", processed: 1, total: 3 } };

  instance.saving = true;
  instance.scheduleScanContinue(cx);
  assert.equal(calls.after.length, 1);
  await calls.runAfter();
  assert.equal(refreshes.length, 0, "a busy tick must not drop the continuation");
  assert.equal(calls.after.filter((timer) => !timer.cancelled).length, 1, "the timer reschedules");

  instance.saving = false;
  instance.loading = false;
  await calls.runAfter();
  assert.equal(refreshes.length, 1, "the continuation runs once the save finishes");

  instance.snapshot.scan = { status: "partial", processed: 2, total: 3 };
  instance.scheduleScanContinue(cx);
  const pending = calls.after.filter((timer) => !timer.cancelled);
  assert.equal(pending.length, 1);
  instance.close();
  assert.equal(pending[0].cancelled, true, "close cancels the pending continuation");
  await calls.runAfter();
  assert.equal(refreshes.length, 1, "a closed view never refreshes again");
});

test("a hung prepare times out into a retryable dashboard error", async () => {
  const { todayKey } = analytics;
  const snapshot = savedSnapshot();
  snapshot.generatedAt = `${todayKey()}T12:00:00Z`;
  snapshot.lastScanAt = snapshot.generatedAt;
  let hang = true;
  useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (command, args) => {
      if (args[1] === "prepare" && hang) return new Promise(() => {});
      return { code: 0, stdout: JSON.stringify(presentationFor(snapshot, optionArgument(args), args[1])), stderr: "" };
    },
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);

  await flush();
  await flush();
  instance.setPeriod("week", cx);
  await calls.runAfter();
  assert.equal(instance.dashboardError, null, "the first tick starts preparation rather than timing it out");

  await calls.runAfter();
  await flush();
  assert.match(instance.dashboardError, /timed out/);

  hang = false;
  instance.scheduleDashboard(cx, { force: true });
  await calls.runAfter();
  await flush();
  await flush();
  assert.equal(instance.dashboardError, null);
  assert.equal(instance.dashboard?.period, "week");
  instance.close();
});

for (const kind of ["refresh", "save"]) {
  test(`late ${kind} completion cannot overwrite a retry or clear its busy state`, async () => {
    const pending = [];
    useHerdr({ execResult: (_command, args) => new Promise((resolve) => {
      pending.push({ resolve, options: optionArgument(args) });
    }) });
    const { cx, calls } = liveCx();
    const instance = blankInstance();
    instance.buildConfigForSave = () => savedSnapshot().config;
    const start = () => kind === "refresh" ? instance.refresh(cx) : instance.saveConfig(cx);
    start();
    await flush();
    assert.equal(pending.length, 1);
    const watchdog = calls.after.find((timer) => timer.ms === 35_000 && !timer.cancelled);
    watchdog.fn();
    assert.equal(instance.busy(), false);
    start();
    await flush();
    assert.equal(pending.length, 2);
    const first = pending[0];
    first.resolve({ code: 0, stdout: JSON.stringify(presentationFor(savedSnapshot(), first.options)), stderr: "" });
    await flush();
    assert.equal(instance.busy(), true, "stale finally must not clear retry flags");
    assert.equal(instance.snapshot, null, "stale data must not publish");
    const second = pending[1];
    second.resolve({ code: 0, stdout: JSON.stringify(presentationFor(savedSnapshot(), second.options)), stderr: "" });
    await flush();
    assert.equal(instance.busy(), false);
    assert.ok(instance.snapshot);
  });
}

for (const editKind of ["toggle", "editor", "invalid editor", "roots", "refresh interval"]) {
  test(`newer ${editKind} edits survive an in-flight configuration save`, async () => {
    const firstSave = Promise.withResolvers();
    const submitted = [];
    useHerdr({ execResult: (_node, args) => {
      const snapshot = savedSnapshot();
      if (args[1] === "configure") {
        snapshot.config = configArgument(args);
        submitted.push(snapshot.config);
      }
      const response = { code: 0, stdout: JSON.stringify(presentationFor(snapshot, optionArgument(args), args[1])), stderr: "" };
      return args[1] === "configure" && submitted.length === 1 ? firstSave.promise.then(() => response) : response;
    } });
    const { cx } = liveCx();
    const instance = new Insights();
    try {
      instance.init({}, cx);
      await flush();
      instance.openSettings(cx);
      instance.saveConfig(cx);
      await flush();
      assert.equal(submitted.length, 1);

      const c = ui.tokens({});
      if (editKind === "toggle") {
        const toggle = findElement(instance.settingsView(c), (node) => node.calls?.some(
          ([method, args]) => method === "accessibility_label" && args[0] === "Include cache tokens"));
        toggle.calls.find(([method]) => method === "on_change")[1][0](false, cx);
      } else if (editKind.includes("editor")) {
        const text = editKind === "invalid editor" ? "{unfinished" : JSON.stringify({ ...savedSnapshot().config, palette: "purple" });
        editInput(instance.configEditor, text);
      } else if (editKind === "roots") {
        editInput(instance.sourceInputs.get("saved"), "/new/root");
      } else {
        editInput(instance.refreshInput, "300");
      }

      firstSave.resolve();
      await flush();
      assert.ok(visibleText(instance.settingsView(c)).includes("Saved. Newer edits are still unsaved."));
      instance.saveConfig(cx);
      await flush();
      if (editKind === "invalid editor") {
        assert.equal(instance.configEditor.value(), "{unfinished");
        assert.equal(submitted.length, 1, "invalid draft must not reach the presenter");
        assert.ok(visibleText(instance.settingsView(c)).some((text) => text.startsWith("Configuration JSON is invalid:")));
      } else {
        assert.equal(submitted.length, 2);
        const latest = submitted[1];
        if (editKind === "toggle") assert.equal(latest.includeCache, false);
        else if (editKind === "editor") assert.equal(latest.palette, "purple");
        else if (editKind === "roots") assert.deepEqual(latest.sources[0].roots, ["/new/root"]);
        else assert.equal(latest.refreshSeconds, 300);
      }
    } finally {
      instance.close();
    }
  });
}

test("Retry resolves a repaired runtime configuration without reopening the view", async () => {
  let reads = 0;
  const state = useHerdr({ readTextFile: () => ++reads === 1 ? "{invalid" : JSON.stringify({ node: "/test/node" }) });
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await flush();
  assert.ok(instance.runtimeError);
  assert.equal(state.execCalls.length, 0);
  instance.refresh(cx);
  await flush();
  await flush();
  assert.equal(reads, 2);
  assert.equal(instance.runtimeError, null);
  assert.ok(instance.snapshot);
  instance.close();
});

test("closing a view invalidates a refresh even if its host exec resolves late", async () => {
  let finish;
  let options;
  useHerdr({ execResult: (_command, args) => {
    options = optionArgument(args);
    return new Promise((resolve) => { finish = resolve; });
  } });
  const { cx, calls } = liveCx();
  const instance = blankInstance();
  instance.sourceInputs = new Map();
  instance.refresh(cx);
  await flush();
  instance.close();
  const notified = calls.notify;
  finish({ code: 0, stdout: JSON.stringify(presentationFor(savedSnapshot(), options)), stderr: "" });
  await flush();
  assert.equal(instance.snapshot, null);
  assert.equal(calls.notify, notified);
});

test("malformed compact dashboards become a retryable error, never render state", async () => {
  useHerdr({ execResult: (_command, args) => {
    const payload = presentationFor(savedSnapshot(), optionArgument(args));
    payload.dashboard = {};
    return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
  } });
  const { cx } = liveCx();
  const instance = blankInstance();
  instance.refresh(cx);
  await flush();
  assert.equal(instance.snapshot, null);
  assert.equal(instance.busy(), false);
  assert.match(instance.error, /unexpected|invalid/i);
});

test("scan progress awaits the host read and ignores results after cancellation", async () => {
  let resolveRead;
  useHerdr({ readTextFile: () => new Promise((resolve) => { resolveRead = resolve; }) });
  const instance = blankInstance();
  instance.loading = true;
  const { cx, calls } = liveCx();
  instance.armProgress(cx);
  calls.timers[0].fn(cx);
  await flush();
  resolveRead(JSON.stringify({ processed: 3, total: 10, file: "/session.jsonl" }));
  await flush();
  assert.equal(instance.scanProgress.processed, 3);
  calls.timers[0].fn(cx);
  await flush();
  instance.cancelProgress();
  resolveRead(JSON.stringify({ processed: 4, total: 10, file: "/old.jsonl" }));
  await flush();
  assert.equal(instance.scanProgress, null);
  assert.equal(instance.progressTask, null);
});

test("progress poll merges mid-file stream state, keeps counts, and stops when settled", async () => {
  const state = useHerdr({
    readTextFile: async () => JSON.stringify({
      file: "/tmp/open-giant.jsonl.zst",
      decodedBytes: 4096,
      rows: [{ injected: true }],
      config: { injected: true },
    }),
  });
  const instance = blankInstance();
  instance.sourceInputs = new Map();
  instance.loading = true;
  const { cx, calls } = liveCx();
  instance.armProgress(cx);
  instance.scanProgress = { processed: 7, total: 11, file: "/tmp/previous.jsonl" };
  calls.timers[0].fn(cx);
  await flush();
  assert.equal(instance.scanProgress.processed, 7, "stream progress keeps accepted counts");
  assert.equal(instance.scanProgress.total, 11);
  assert.equal(instance.scanProgress.decodedBytes, 4096);
  assert.equal(instance.scanProgress.file, "/tmp/open-giant.jsonl.zst");
  assert.equal(instance.scanProgress.rows, undefined, "only display metadata is accepted");
  assert.equal(instance.scanProgress.config, undefined);

  instance.loading = false;
  calls.timers[0].fn(cx);
  await flush();
  assert.equal(instance.scanProgress, null, "completion stops and clears the poll");
  assert.equal(instance.progressTimer, null);
  const reads = state.runtimeReads.length;
  calls.timers[0].fn(cx);
  await flush();
  assert.equal(state.runtimeReads.length, reads, "a settled poll never reads again");

  instance.loading = true;
  instance.armProgress(cx);
  instance.close();
  assert.equal(instance.scanProgress, null, "close cancels in-flight progress");
  assert.equal(instance.progressTimer, null);
});

test("running worker status shows current file and decoded bytes", () => {
  const instance = blankInstance();
  const label = instance.scanStatusLabel({
    status: "running",
    processed: 2,
    total: 10,
    live: {
      file: "/home/u/.codex/sessions/open-giant.jsonl.zst",
      processed: 3,
      total: 10,
      decodedBytes: 123_456,
      phase: "decompress",
    },
  });
  assert.match(label, /Indexing 3 of 10 files/);
  assert.match(label, /open-giant\.jsonl\.zst/, "the live file is visible");
  assert.match(label, /decoded/, "in-progress decoded bytes are visible");
});

function remoteHerdr({ machines, rows = "fail", disabled = [], scan = null, firstSnapshotFails = false } = {}) {
  const envelope = {
    kind: "insights-remote-rows", version: 1, generatedAt: null, lastScanAt: null, lastCompletedScanAt: null,
    rowCount: 0, rows: "H4sIAAAAAAAAA4uOBQApu0wNAgAAAA==", scan: { status: "complete", processed: 1, total: 1 }, warnings: [],
  };
  const state = useHerdr({
    execResult(command, args) {
      if (args[1] === "bundle") return { code: 0, stdout: JSON.stringify({ hash: "0123456789abcdef", payload: "UA" }), stderr: "" };
      if (command === "sh" && args.at(-1) === "rows") {
        if (rows === "fail") return { code: 1, stdout: "", stderr: "Error: disk full" };
        return { code: 0, stdout: JSON.stringify(scan ? { ...envelope, scan } : envelope), stderr: "" };
      }
      if (command === "sh") {
        return { code: 0, stdout: JSON.stringify({ ok: true, installed: true, dir: "/r/.cache/herdr-insights/0123456789abcdef", node: "/usr/bin/node" }), stderr: "" };
      }
      if (state.snapshotFails && args[1] === "snapshot") return { code: 1, stdout: "", stderr: "Error: slow disk" };
      const options = optionArgument(args);
      const savedSettings = JSON.parse(state.files?.["/app/data/insights/remote.json"] ?? "null");
      const payload = presentationFor({
        ...savedSnapshot(), remoteDisabled: savedSettings?.disabled ?? disabled, remoteTimeZone: state.remoteTimeZone ?? remoteTimeZone,
      }, options, args[1]);
      return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
    },
  });
  state.machines = machines;
  state.initialRemoteDisabled = disabled;
  state.snapshotFails = firstSnapshotFails;
  return state;
}

async function settle() {
  for (let index = 0; index < 12; index += 1) await flush();
}

test("remote machines sync with exec on, save only aggregated files, and re-prepare the dashboard", async () => {
  const state = remoteHerdr({
    rows: "ok",
    machines: [
      { name: null, layout: "ready" },
      { name: "box", layout: "ready" },
      { name: "gone", layout: "unavailable" },
      { name: "wait", layout: "loading" },
    ],
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  await calls.runAfter();
  await settle();

  const remoteCalls = state.execCalls.filter((call) => call.command === "sh");
  assert.ok(remoteCalls.length >= 2);
  assert.ok(remoteCalls.some((call) => call.args.includes(`TZ=${remoteTimeZone}`)));
  assert.ok(remoteCalls.every((call) => call.options?.on === "box"), "remote commands run only on the ready machine");
  assert.equal(state.execCalls.filter((call) => call.args?.[1] === "bundle").length, 1);
  const rowsFile = JSON.parse(state.files[`${remoteFilesDir}/box.rows.json`]);
  assert.equal(rowsFile.kind, "insights-remote-machine-rows");
  assert.equal(rowsFile.envelope.rowCount, 0);
  assert.equal(JSON.parse(state.files[`${remoteFilesDir}/box.state.json`]).error, null);
  assert.match(JSON.parse(state.files[`${remoteFilesDir}/gone.state.json`]).error, /offline/);
  assert.equal(state.files[`${remoteFilesDir}/gone.rows.json`], undefined);
  assert.equal(Object.keys(state.files).some((file) => file.includes("wait")), false);
  const prepares = state.execCalls.filter((call) => call.args?.[1] === "prepare");
  assert.ok(prepares.some((call) => optionArgument(call.args).remoteRevision >= 1), "a finished sync re-prepares the dashboard");
  instance.close();
});

test("a failed remote keeps its last rows and records the error for the machine", async () => {
  const state = remoteHerdr({ machines: [{ name: "box", layout: "ready" }] });
  const rowsPath = `${remoteFilesDir}/box.rows.json`;
  const previous = JSON.stringify({
    kind: "insights-remote-machine-rows", machine: "box",
    envelope: {
      kind: "insights-remote-rows", version: 1, rowCount: 1,
      rows: gzipSync(JSON.stringify([{ day: "2026-11-13", model: "m", tokens: { input: 12 } }])).toString("base64"),
    },
  });
  await state.herdr.writeFile(rowsPath, previous);
  const { cx } = liveCx();
  const instance = new Insights();
  try {
    instance.init({}, cx);
    await settle();
    assert.equal(state.files[rowsPath], previous);
    assert.match(JSON.parse(state.files[`${remoteFilesDir}/box.state.json`]).error, /disk full/);
  } finally {
    instance.close();
  }
});

test("remote rows and settings survive an interrupted write to any published file", async () => {
  const state = remoteHerdr({ rows: "ok", machines: [{ name: "box", layout: "ready" }] });
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  instance.setMachineEnabled("old-box", false, cx);
  await settle();
  const rowsPath = `${remoteFilesDir}/box.rows.json`;
  const syncPath = `${remoteFilesDir}/box.state.json`;
  const settingsPath = "/app/data/insights/remote.json";
  const previous = { ...state.files };
  const write = state.herdr.writeFile;
  const writeText = state.herdr.writeTextFile;
  let fail = true;
  state.herdr.writeFile = async (file, contents) => {
    if (!fail) return write(file, contents);
    await write(file, contents.slice(0, 1));
    throw new Error("Interrupted write");
  };
  state.herdr.writeTextFile = async (file, contents, expected) => {
    if (fail) throw new Error("Interrupted write");
    return writeText(file, contents, expected);
  };
  await assert.rejects(instance.fetchMachine("box", false, remoteTimeZone), /Interrupted write/);
  instance.setMachineEnabled("another-box", false, cx);
  await settle();
  assert.equal(state.files[rowsPath], previous[rowsPath], "last rows must survive a partial write");
  assert.equal(state.files[syncPath], previous[syncPath], "last sync state must survive a partial write");
  assert.equal(state.files[settingsPath], previous[settingsPath], "settings must survive a partial write");
  assert.deepEqual(Object.keys(state.files).sort(), Object.keys(previous).sort(), "temporary files are cleaned up");
  fail = false;
  await instance.fetchMachine("box", false, remoteTimeZone);
  instance.close();
});

test("a running dashboard syncs into a new directory after its timezone changes", async () => {
  const state = remoteHerdr({ rows: "ok", machines: [{ name: "box", layout: "ready" }] });
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  assert.ok(state.files[`${remoteFilesDir}/box.rows.json`]);

  state.remoteTimeZone = "UTC";
  instance.refresh(cx);
  await settle();
  assert.ok(state.execCalls.some((call) => call.args.includes("TZ=UTC")));
  assert.ok(state.files[`/app/data/insights/machines/${timeZoneStoreKey("UTC")}/box.rows.json`]);
  instance.close();
});

test("an older refresh cannot restore a timezone superseded by dashboard preparation", async () => {
  const state = remoteHerdr();
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  const exec = state.herdr.exec;
  const delayed = Promise.withResolvers();
  state.herdr.exec = async (...args) => {
    const result = await exec(...args);
    if (args[1][1] === "snapshot") await delayed.promise;
    return result;
  };
  instance.refresh(cx);
  await settle();

  state.remoteTimeZone = "UTC";
  instance.scheduleDashboard(cx, { force: true });
  calls.after.find((timer) => timer.ms === 0 && !timer.cancelled).fn();
  await settle();
  assert.equal(instance.remoteTimeZone, "UTC");
  delayed.resolve();
  await settle();
  assert.equal(instance.remoteTimeZone, "UTC", "the newer prepare already observed the timezone change");
  await calls.runAfter();
  assert.equal(instance.dashboard.remoteTimeZone, "UTC");
  instance.close();
});

test("dashboard preparation updates remote warnings while retaining local scan warnings", async () => {
  const state = remoteHerdr();
  const { cx, calls } = liveCx();
  const exec = state.herdr.exec;
  state.herdr.exec = async (...args) => {
    const result = await exec(...args);
    const command = args[1][1];
    if (command !== "snapshot" && command !== "prepare") return result;
    const payload = JSON.parse(result.stdout);
    payload.snapshot.remoteWarnings = command === "snapshot" ? ["Old remote warning"] : ["New remote warning"];
    payload.snapshot.warnings = [...(command === "snapshot" ? ["Local scan warning"] : []), ...payload.snapshot.remoteWarnings];
    return { ...result, stdout: JSON.stringify(payload) };
  };
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  instance.scheduleDashboard(cx, { force: true });
  await calls.runAfter();

  const card = instance.statusCard(ui.tokens({}), instance.snapshot, instance.snapshot.config);
  const warningRows = card.childNodes.at(-1).childNodes.slice(1);
  const warnings = warningRows.map((warning) => warning.childNodes[1].childNodes[0]);
  assert.deepEqual(warnings, ["Local scan warning", "New remote warning"]);
  instance.close();
});

test("a remote named all is selectable separately from All machines", async () => {
  const snapshot = {
    ...savedSnapshot(),
    machines: [{ name: null }, { name: "all" }],
    rows: [
      { machine: null, session: "local", day: "2026-11-13", tokens: { input: 3 } },
      { machine: "all", session: "remote", day: "2026-11-13", tokens: { input: 7 } },
    ],
  };
  useHerdr({
    execResult: (_node, args) => ({
      code: 0, stderr: "", stdout: JSON.stringify(presentationFor(snapshot, optionArgument(args), "prepare")),
    }),
  });
  const instance = blankInstance();
  instance.snapshot = snapshot;
  instance.dashboard = compactDashboard(deriveDashboard(snapshot));
  const { cx, calls } = liveCx();
  const menu = () => instance.machineBar(ui.tokens({})).childNodes[0];
  menu().onOpenChange(true, cx);
  const list = virtualList(menu().contentEl, "ins-machine-filter-list");
  assert.ok(list, "the picker renders its options through a virtual list");
  assert.ok(visibleText(renderVirtualList(list)).includes("all"), "the picker includes the remote as a separate option");
  const remoteKey = list._virtualList.get_key(2);
  list.calls.find(([name]) => name === "on_item_click")[1][0](remoteKey, cx);
  await calls.runAfter();
  await flush();
  assert.equal(instance.dashboard.lifetime.total, 7, "selecting the remote excludes local usage");
  assert.match(analytics.dashboardMarkdown(instance.dashboard), /^- Machine: all$/m);
});

test("machine status text covers syncing, indexing, synced, offline and never synced", () => {
  const { machineStatusText } = main;
  const synced = { name: "box", status: "ok", fetchedAt: "2024-01-10T12:00:00Z", error: null };
  assert.equal(machineStatusText(synced, { syncing: true }), "Syncing…");
  assert.equal(machineStatusText(synced, { scan: { status: "partial", processed: 5, total: 1200 } }), "Indexing 5 of 1,200 files");
  assert.match(machineStatusText(synced, {}), /^Synced /);
  assert.match(machineStatusText({ ...synced, warningCount: 2 }), / · 2 scan warnings$/);
  assert.match(machineStatusText({ ...synced, scanFailed: true }), /^Indexing failed/);
  assert.match(machineStatusText(synced, { scan: { status: "partial", failed: true } }), /^Indexing failed/);
  assert.match(machineStatusText({ ...synced, status: "offline", error: "gone" }, {}), /^Offline · last synced /);
  assert.equal(machineStatusText({ name: "box", status: "error", fetchedAt: null, error: "node was not found on PATH" }, {}), "Unavailable: node was not found on PATH");
  assert.equal(machineStatusText({ name: "box", fetchedAt: null }, {}), "Waiting for first sync");
});

test("timer-driven remote sync waits for saved settings and skips disabled machines", async () => {
  const state = remoteHerdr({
    rows: "ok", disabled: ["box"], firstSnapshotFails: true,
    machines: [{ name: "box", layout: "ready" }, { name: "vps", layout: "ready" }],
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const synced = () => new Set(state.execCalls.filter((call) => call.command === "sh").map((call) => call.options?.on));
  const tick = async () => {
    for (const timer of calls.timers) timer.fn(cx);
    await settle();
  };
  try {
    instance.init({}, cx);
    await settle();
    await tick();
    assert.deepEqual([...synced()], []);
    state.snapshotFails = false;
    await tick();
    assert.deepEqual([...synced()], ["vps"]);
  } finally {
    instance.close();
  }
});

test("Refresh reconciles the live roster while collecting and rejects stale presentations", async () => {
  const local = { name: null, layout: "ready" };
  const offline = { name: "offline-box", layout: "unavailable" };
  const disabled = { name: "disabled-box", layout: "ready" };
  const state = remoteHerdr({ machines: [local, { name: "removed-box", layout: "loading" }, offline, disabled],
    disabled: [disabled.name, "removed-disabled"] });
  const exec = state.herdr.exec;
  const delayed = Promise.withResolvers();
  let delayOldRoster = false;
  state.herdr.exec = async (...args) => {
    const result = await exec(...args);
    const command = args[1][1];
    if (command !== "snapshot" && command !== "prepare") return result;
    const { snapshot, options } = JSON.parse(result.stdout);
    const names = ["removed-box", offline.name].filter((name) => options.remoteRoster?.includes(name));
    const payload = presentationFor({
      ...snapshot,
      remoteWarnings: names.includes("removed-box") ? ["removed warning"] : [],
      machines: [{ name: null }, ...names.map((name) => ({ name }))],
      rows: names.map((machine) => ({ machine, session: machine, day: options.today, tokens: { input: 5 } })),
    }, options, command);
    if (delayOldRoster && names.includes("removed-box")) await delayed.promise;
    return { ...result, stdout: JSON.stringify(payload) };
  };
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  try {
    await settle();
    await calls.runAfter();
    assert.deepEqual(optionArgument(state.execCalls.find((call) => call.args[1] === "snapshot").args).remoteRoster,
      [disabled.name, offline.name, "removed-box"], "the initial presentation includes the live roster");
    assert.equal(instance.dashboard.lifetime.total, 10);
    instance.machineFilter = analytics.machineFilterValue("removed-box");
    instance.openFilter = "ins-machine-filter";
    instance.openOptions = { options: [{ value: "removed-box" }] };
    delayOldRoster = true;
    instance.refresh(cx);
    instance.scheduleDashboard(cx, { force: true });
    calls.after.findLast((timer) => timer.ms === 0 && !timer.cancelled).fn();
    await settle();
    assert.equal(instance.busy(), true);
    assert.ok(instance.dashboardTask, "a prepare is also in flight against the old roster");
    state.machines = [local, offline, disabled];
    const refresh = findElement(instance.header(ui.tokens({})), (node) =>
      node.calls?.some(([method, args]) => method === "accessibility_label" && args[0] === "↻ Refresh"));
    refresh.calls.find(([method]) => method === "on_click")[1][0]({}, cx);
    assert.equal(instance.machineFilter, "all");
    assert.equal(instance.openFilter, null);
    assert.equal(instance.dashboard, null, "old totals are hidden immediately");
    await settle();
    calls.after.findLast((timer) => timer.ms === 0 && !timer.cancelled).fn();
    await settle();
    assert.equal(instance.dashboard.lifetime.total, 5);
    assert.deepEqual(instance.machineList().map(({ name }) => name), [null, offline.name]);
    delayed.resolve();
    await settle();
    await calls.runAfter();
    assert.equal(instance.dashboard.lifetime.total, 5, "late snapshot and prepare cannot restore removed usage");
    assert.deepEqual(instance.remoteWarnings, []);

    instance.openSettings(cx);
    const settings = visibleText(instance.settingsView(ui.tokens({})));
    for (const name of [offline.name, disabled.name, "Not collected"]) assert.ok(settings.includes(name), name);
    for (const name of ["removed-box", "removed-disabled"]) assert.ok(!settings.includes(name), name);
    state.machines = undefined;
    instance.refreshAll(cx);
    assert.deepEqual(instance.dashboardOptions().remoteRoster, [disabled.name, offline.name], "unknown does not remove registered machines");
    state.machines = [local];
    instance.refreshAll(cx);
    await settle();
    await calls.runAfter();
    assert.deepEqual(instance.dashboardOptions().remoteRoster, []);
    assert.equal(instance.dashboard.lifetime.total, 0);
    assert.deepEqual(instance.machineList().map(({ name }) => name), [null]);
  } finally {
    delayed.resolve();
    instance.close();
  }
});

test("removing a machine during its probe skips further exec and ignores the late result", async () => {
  const state = remoteHerdr({ rows: "ok", machines: [{ name: "box", layout: "ready" }] });
  const exec = state.herdr.exec;
  const probing = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  state.herdr.exec = async (...args) => {
    const result = await exec(...args);
    if (args[0] === "sh") {
      probing.resolve();
      await delayed.promise;
    }
    return result;
  };
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  try {
    await probing.promise;
    state.machines = [];
    delayed.resolve();
    await settle();
    assert.equal(state.execCalls.filter(({ command }) => command === "sh").length, 1, "the rows step is never dispatched");
    assert.deepEqual(instance.dashboardOptions().remoteRoster, []);
    assert.equal(instance.remote.has("box"), false);
    assert.deepEqual(Object.keys(state.files ?? {}), []);
  } finally {
    delayed.resolve();
    instance.close();
  }
});

test("a queued continuation cannot sync an unregistered machine", async () => {
  const state = remoteHerdr({ rows: "ok", scan: { status: "partial", processed: 4, total: 10 }, machines: [{ name: "box", layout: "ready" }] });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  try {
    await settle();
    const retry = calls.after.find((timer) => timer.ms === 1000 && !timer.cancelled);
    assert.ok(retry);
    const before = state.execCalls.filter(({ command }) => command === "sh").length;
    const files = { ...state.files };
    state.machines = [];
    retry.fn();
    await settle();
    assert.equal(instance.remote.has("box"), false);
    assert.equal(state.execCalls.filter(({ command }) => command === "sh").length, before);
    assert.deepEqual(state.files, files, "removal leaves the remote cache untouched");
  } finally {
    instance.close();
  }
});

test("a remote scan that stops advancing ends its fast continuation loop", async () => {
  const state = remoteHerdr({ rows: "ok", scan: { status: "partial", processed: 4, total: 10 }, machines: [{ name: "box", layout: "ready" }] });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  for (let round = 0; round < 20; round += 1) {
    await calls.runAfter();
    await settle();
  }
  const rowsCalls = state.execCalls.filter((call) => call.command === "sh" && call.args.at(-1) === "rows").length;
  assert.ok(rowsCalls >= 2 && rowsCalls <= 6, `continuations must stop when progress stalls (got ${rowsCalls})`);
  instance.close();
});

test("disabling a machine cancels its pending continuation", async () => {
  const state = remoteHerdr({ rows: "ok", scan: { status: "running", processed: 1, total: 10 }, machines: [{ name: "box", layout: "ready" }] });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  const before = state.execCalls.filter((call) => call.command === "sh").length;
  assert.ok(before >= 2);
  instance.setMachineEnabled("box", false, cx);
  await settle();
  for (let round = 0; round < 3; round += 1) {
    await calls.runAfter();
    await settle();
  }
  assert.equal(state.execCalls.filter((call) => call.command === "sh").length, before);
  assert.deepEqual(JSON.parse(state.files["/app/data/insights/remote.json"]).disabled, ["box"]);
  instance.close();
});

test("older refresh and configure results cannot undo a new machine toggle", async () => {
  for (const command of ["snapshot", "configure"]) {
    const state = remoteHerdr({ rows: "ok", machines: [{ name: "box", layout: "ready" }] });
    const { cx } = liveCx();
    const instance = new Insights();
    instance.init({}, cx);
    await settle();
    const exec = state.herdr.exec;
    const delayed = Promise.withResolvers();
    state.herdr.exec = async (...args) => {
      const result = await exec(...args);
      if (args[1][1] === command) await delayed.promise;
      return result;
    };
    if (command === "snapshot") instance.refresh(cx);
    else instance.saveConfig(cx);
    await flush();
    assert.equal(state.execCalls.at(-1).args[1], command);
    instance.setMachineEnabled("box", false, cx);
    await settle();
    delayed.resolve();
    await settle();
    assert.deepEqual(instance.remoteDisabled, ["box"], `${command} must preserve the newer toggle`);
    instance.close();
  }
});

test("each Settings write resyncs enabled machines even when it replaces an earlier write", async () => {
  const state = remoteHerdr({ rows: "ok", disabled: ["a", "b"], machines: [{ name: "a", layout: "ready" }, { name: "b", layout: "ready" }] });
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  instance.setMachineEnabled("a", true, cx);
  instance.setMachineEnabled("b", false, cx);
  await settle();
  const machinesSynced = new Set(state.execCalls.filter((call) => call.command === "sh").map((call) => call.options?.on));
  assert.deepEqual([...machinesSynced], ["a"]);
  instance.close();
});

test("a slow settings write cannot overwrite the newest toggle on disk", async () => {
  const state = remoteHerdr({ disabled: [] });
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  const write = state.herdr.writeTextFile;
  const firstWrite = Promise.withResolvers();
  const resume = Promise.withResolvers();
  state.herdr.writeTextFile = async (file, text, expected) => {
    if (JSON.parse(text).disabled.includes("box")) {
      firstWrite.resolve();
      await resume.promise;
    }
    return write(file, text, expected);
  };

  instance.setMachineEnabled("box", false, cx);
  await firstWrite.promise;
  instance.setMachineEnabled("box", true, cx);
  await settle();
  resume.resolve();
  await settle();
  assert.deepEqual(JSON.parse(state.files["/app/data/insights/remote.json"]).disabled, []);
  instance.close();
});

test("a stale settings snapshot is re-read and merged instead of overwritten", async () => {
  const state = remoteHerdr({ disabled: [] });
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  const settingsPath = "/app/data/insights/remote.json";
  const write = state.herdr.writeTextFile;
  let raced = false;
  state.herdr.writeTextFile = async (file, text, expected) => {
    if (!raced && file === settingsPath) {
      raced = true;
      // Another copy saves its toggle after our read but before our write.
      const merged = applyMachineSettings({}, {
        writer: "another-copy", changes: [{ name: "vps", enabled: false, order: 1 }],
      });
      (state.files ??= {})[file] = `${JSON.stringify(merged, null, 2)}\n`;
    }
    return write(file, text, expected);
  };

  instance.setMachineEnabled("box", false, cx);
  await settle();
  assert.equal(raced, true);
  const writes = state.exportWrites.filter((entry) => entry.path === settingsPath);
  assert.equal(writes.length, 2, "the stale compare-and-swap is retried once");
  assert.equal(writes[0].expected, null);
  assert.deepEqual(JSON.parse(writes[1].expected).disabled, ["vps"],
    "the retry compares against the other copy's snapshot");
  assert.deepEqual(JSON.parse(state.files[settingsPath]).disabled, ["box", "vps"],
    "the retry keeps the other copy's toggle");
  instance.close();
});

test("machine state compare-and-swap retries an older stale snapshot and keeps a newer one", async () => {
  for (const [attemptedAt, error, expectedError] of [
    ["1999-01-01T00:00:00.000Z", "older copy", null],
    ["2999-01-01T00:00:00.000Z", "newer copy", "newer copy"],
  ]) {
    const state = remoteHerdr({ rows: "ok", machines: [{ name: "box", layout: "ready" }] });
    const statePath = `${remoteFilesDir}/box.state.json`;
    const write = state.herdr.writeTextFile;
    let raced = false;
    state.herdr.writeTextFile = async (file, text, expected) => {
      if (!raced && file === statePath) {
        raced = true;
        (state.files ??= {})[file] = stateFileText({ machine: "box", attemptedAt, error });
      }
      return write(file, text, expected);
    };
    const { cx } = liveCx();
    const instance = new Insights();
    try {
      instance.init({}, cx);
      await settle();
      assert.equal(raced, true);
      assert.equal(JSON.parse(state.files[statePath]).error, expectedError);
    } finally {
      instance.close();
    }
  }
});

test("state CAS does not write over a newer state present before the first read", async () => {
  const state = useHerdr();
  const statePath = `${remoteFilesDir}/box.state.json`;
  const newer = stateFileText({ machine: "box", attemptedAt: "2999-01-01T00:00:00.000Z", error: "newer copy" });
  state.files = { [statePath]: newer };
  const instance = blankInstance();
  await instance.writeRemoteFile(statePath,
    stateFileText({ machine: "box", attemptedAt: "2000-01-01T00:00:00.000Z", error: "older copy" }), "data");
  assert.equal(state.files[statePath], newer);
  assert.deepEqual(state.exportWrites, [], "the newer saved attempt is not compared-and-swapped");
});

test("state CAS does not retry over a newer state published before the retry read", async () => {
  const statePath = `${remoteFilesDir}/box.state.json`;
  const olderConcurrent = stateFileText({ machine: "box", attemptedAt: "1999-01-01T00:00:00.000Z", error: "older copy" });
  const newer = stateFileText({ machine: "box", attemptedAt: "2999-01-01T00:00:00.000Z", error: "newer copy" });
  let stateReads = 0;
  const state = useHerdr({
    readTextFile: async (path) => {
      if (path !== statePath) return undefined;
      stateReads += 1;
      if (stateReads === 2) {
        // The stale-conflict read sees an older attempt, then a newer one
        // lands before the retry read at the top of the loop.
        const current = state.files?.[path] ?? null;
        state.files[path] = newer;
        return current;
      }
      return undefined;
    },
  });
  const write = state.herdr.writeTextFile;
  let raced = false;
  state.herdr.writeTextFile = async (path, text, expected) => {
    if (!raced && path === statePath) {
      raced = true;
      (state.files ??= {})[path] = olderConcurrent;
    }
    return write(path, text, expected);
  };
  const instance = blankInstance();
  await instance.writeRemoteFile(statePath,
    stateFileText({ machine: "box", attemptedAt: "2000-01-01T00:00:00.000Z", error: "ours" }), "data");
  assert.equal(raced, true);
  assert.equal(stateReads, 3);
  assert.equal(state.files[statePath], newer);
  assert.equal(state.exportWrites.length, 1, "only the first stale compare-and-swap is attempted");
});

test("settings changes from two dashboard copies preserve both machine toggles", async () => {
  const state = remoteHerdr();
  const { cx } = liveCx();
  const first = new Insights();
  const second = new Insights();
  first.init({}, cx);
  second.init({}, cx);
  await settle();
  first.setMachineEnabled("box", false, cx);
  await settle();
  second.setMachineEnabled("vps", false, cx);
  await settle();
  assert.deepEqual(JSON.parse(state.files["/app/data/insights/remote.json"]).disabled, ["box", "vps"]);
  first.close();
  second.close();
});

test("dashboard preparation picks up machine settings saved by another copy", async () => {
  remoteHerdr();
  const { cx, calls } = liveCx();
  const first = new Insights();
  const second = new Insights();
  first.init({}, cx);
  second.init({}, cx);
  await settle();
  first.setMachineEnabled("box", false, cx);
  await settle();
  second.scheduleDashboard(cx, { force: true });
  await calls.runAfter();
  assert.deepEqual(second.remoteDisabled, ["box"]);
  first.close();
  second.close();
});

test("transcript root watch changes debounce into one refreshAll", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    const active = state.watches.filter((watch) => !watch.cancelled);
    assert.equal(active.length, 1);
    assert.equal(active[0].dir, "/home/saved");
    const before = snapshots();

    active[0].change(["/home/saved/a.jsonl"]);
    await settle();
    assert.equal(snapshots(), before, "changes wait for the debounce");
    assert.equal(calls.after.filter((timer) => !timer.cancelled && timer.ms === 2000).length, 1);

    const next = state.watches.at(-1);
    assert.notEqual(next, active[0], "the watch restarts after an event");
    next.change(["/home/saved/b.jsonl"]);
    await settle();
    assert.equal(calls.after.filter((timer) => !timer.cancelled && timer.ms === 2000).length, 1,
      "bursts coalesce into one pending refresh");

    await calls.runAfter();
    await settle();
    assert.equal(snapshots(), before + 1, "one refreshAll runs for the burst");
  } finally {
    instance.close();
  }
});

test("scheduled refresh pauses while hidden and catches up once visible", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    const refreshTimer = calls.timers.find((timer) => timer.ms === 60_000);
    assert.ok(refreshTimer, "the fallback refresh timer is scheduled");
    const before = snapshots();

    state.watches.at(-1).change(["/home/saved/before-hide.jsonl"]);
    await settle();
    const debounce = calls.after.find((timer) => !timer.cancelled && timer.ms === 2000);
    assert.ok(debounce, "a watch change arms the debounce while visible");
    calls.after.splice(calls.after.indexOf(debounce), 1);

    state.visible = false;
    debounce.fn();
    await settle();
    assert.equal(snapshots(), before, "a debounce expiring while hidden skips work");
    assert.equal(instance.refreshSkipped, true);

    refreshTimer.fn(cx);
    await settle();
    assert.equal(snapshots(), before, "a hidden timer tick skips work");

    state.watches.at(-1).change(["/home/saved/hidden.jsonl"]);
    await settle();
    assert.equal(snapshots(), before, "a hidden watch event skips work");
    assert.equal(calls.after.filter((timer) => !timer.cancelled && timer.ms === 2000).length, 0,
      "no debounce timer runs while hidden");

    state.visible = true;
    instance.render(cx);
    await settle();
    assert.equal(snapshots(), before + 1, "becoming visible refreshes once for skipped work");
    instance.render(cx);
    await settle();
    assert.equal(snapshots(), before + 1, "the catch-up only happens once");
  } finally {
    instance.close();
  }
});

test("the periodic timer still refreshes locally with healthy watches", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    assert.equal(instance.watchesCoverAll(), true, "watches are healthy");
    const before = snapshots();
    calls.timers.find((timer) => timer.ms === 60_000).fn(cx);
    await settle();
    assert.equal(snapshots(), before + 1, "the timer performs a full refreshAll regardless of watch coverage");
  } finally {
    instance.close();
  }
});

test("scan continuations skip while hidden and resume after a visible catch-up", async () => {
  const state = useHerdr();
  state.visible = false;
  const { cx, calls } = liveCx();
  const instance = blankInstance();
  instance.sourceInputs = new Map();
  instance.refreshInput = null;
  instance.configEditor = null;
  instance.refreshSkipped = false;
  instance.snapshot = { ...savedSnapshot(), scan: { status: "partial", processed: 1, total: 3 } };
  const refreshes = [];
  instance.refresh = (timerCx) => refreshes.push(timerCx);
  try {
    instance.scheduleScanContinue(cx);
    assert.equal(calls.after.filter((timer) => !timer.cancelled).length, 0,
      "a hidden scan continuation is not armed");
    assert.equal(instance.refreshSkipped, true, "a hidden scan continuation is marked pending");

    state.visible = true;
    instance.refreshSkipped = false;
    instance.scheduleScanContinue(cx);
    const pending = calls.after.filter((timer) => !timer.cancelled);
    assert.equal(pending.length, 1);
    state.visible = false;
    pending[0].fn();
    await settle();
    assert.equal(refreshes.length, 0, "an already-armed continuation skips when hidden");
    assert.equal(instance.refreshSkipped, true, "the skipped continuation is marked pending");

    const catchUps = [];
    instance.refreshAll = () => {
      catchUps.push(1);
      instance.refreshSkipped = false;
      instance.watchRefreshPending = false;
    };
    state.visible = true;
    instance.resumeIfVisible(cx);
    assert.equal(catchUps.length, 1, "becoming visible runs one catch-up refresh");
    assert.equal(instance.refreshSkipped, false);
    instance.resumeIfVisible(cx);
    assert.equal(catchUps.length, 1, "the catch-up runs once");
  } finally {
    instance.close();
  }
});

test("remote continuations skip while hidden and catch up when visible", async () => {
  const state = remoteHerdr({
    rows: "ok",
    scan: { status: "partial", processed: 4, total: 10 },
    machines: [{ name: "box", layout: "ready" }],
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const rowCalls = () => state.execCalls.filter((call) =>
    call.command === "sh" && call.args.at(-1) === "rows").length;
  try {
    instance.init({}, cx);
    await settle();
    const retry = calls.after.find((timer) => timer.ms === 1000 && !timer.cancelled);
    assert.ok(retry, "the remote continuation timer is armed while visible");
    const before = rowCalls();
    state.visible = false;
    retry.fn();
    await settle();
    assert.equal(rowCalls(), before, "a hidden remote continuation does not launch a sync");
    assert.equal(instance.refreshSkipped, true, "the skipped remote continuation is marked pending");

    state.visible = true;
    instance.render(cx);
    await settle();
    assert.equal(instance.refreshSkipped, false);
    assert.ok(rowCalls() > before, "visible catch-up resumes remote work");
  } finally {
    instance.close();
  }
});

test("a rejected watch falls back to the refresh timer", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  state.watchFolder = () => {
    const promise = Promise.reject(new Error("watch tree is too large"));
    promise.cancel = () => {};
    return promise;
  };
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    assert.equal(instance.watchesCoverAll(), false, "a failed watch is not healthy coverage");
    const before = snapshots();
    calls.timers.find((timer) => timer.ms === 60_000).fn(cx);
    await settle();
    assert.equal(snapshots(), before + 1, "the timer still refreshes locally as fallback");
  } finally {
    instance.close();
  }
});

test("closing cancels active folder watches", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  const { cx } = liveCx();
  const instance = new Insights();
  instance.init({}, cx);
  await settle();
  const active = state.watches.filter((watch) => !watch.cancelled);
  assert.equal(active.length, 1);
  assert.equal(active[0].dir, "/home/saved");

  instance.close();
  await settle();
  assert.equal(active.every((watch) => watch.cancelled), true, "close cancels every watch");
});

test("changing configured roots cancels old watches and watches existing new roots", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  state.exists = async (path) => path !== "/home/missing";
  const { cx } = liveCx();
  const instance = new Insights();
  try {
    instance.init({}, cx);
    await settle();
    const first = state.watches.filter((watch) => !watch.cancelled);
    assert.equal(first.length, 1);
    assert.equal(first[0].dir, "/home/saved");

    const next = savedSnapshot();
    next.config.sources = [{
      id: "codex",
      label: "Codex",
      adapter: "codex",
      enabled: true,
      roots: ["/app/data/insights", "~/missing", "~/.codex/sessions"],
    }];
    instance.applySnapshot(presentationFor(next, instance.dashboardOptions()), cx);
    await settle();

    assert.equal(first[0].cancelled, true, "old root watches are cancelled on config change");
    const active = state.watches.filter((watch) => !watch.cancelled);
    assert.deepEqual(active.map((watch) => watch.dir), ["/home/.codex/sessions"],
      "only existing transcript roots are watched, never Insights' data dir");
  } finally {
    instance.close();
  }
});

test("watch setup respects checking()", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  state.checking = true;
  const { cx } = liveCx();
  const instance = new Insights();
  try {
    instance.init({}, cx);
    await settle();
    assert.deepEqual(state.watches, [], "herdr-app check never starts folder watches");
  } finally {
    instance.close();
  }
});

test("dashboard links and runs when optional herdr exports are missing", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  const optionalMissing = `
    export const appHome = () => "/app", home = () => "/home", theme = () => ({});
    export const settings = () => globalThis.__insightsTestSettings ?? ({});
    export const machines = () => globalThis.__insightsTestHerdr.machines();
    ${["nextCommand", "exec", "readTextFile", "writeTextFile", "pickFolder", "notify",
      "panes", "props", "run", "spaces"].map((name) =>
      `export const ${name} = (...args) => globalThis.__insightsTestHerdr.${name}(...args);`).join("\n")}
  `;
  const mainUrl = new URL("../../herdr-insights/mods/insights/main.js", import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(mainUrl)) {
        if (specifier === "herdr") {
          return { url: `data:text/javascript,${encodeURIComponent(optionalMissing)}`, shortCircuit: true };
        }
        if (specifier === "fs/promises") {
          return { url: `data:text/javascript,${encodeURIComponent(fsStub)}`, shortCircuit: true };
        }
        if (hostModules[specifier]) {
          return { url: `data:text/javascript,${encodeURIComponent(hostModules[specifier])}`, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const mod = await import(`${mainUrl}?missing-optional=${Date.now()}`);
    const { cx, calls } = liveCx();
    const instance = new mod.default();
    try {
      instance.init({}, cx);
      await settle();
      assert.equal(state.watches.length, 0, "a missing watchFolder never starts watches");
      const refreshTimer = calls.timers.find((timer) => timer.ms === 60_000);
      assert.ok(refreshTimer, "timers still run without optional visibility/checking exports");
      const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
      const before = snapshots();
      refreshTimer.fn(cx);
      await settle();
      assert.equal(snapshots(), before + 1, "unknown visibility behaves as visible for timer refreshes");
    } finally {
      instance.close();
    }
  } finally {
    hook.deregister();
  }
});

test("empty watch results fall back to polling instead of spinning", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  let acquisitions = 0;
  state.watchFolder = () => {
    acquisitions += 1;
    const promise = Promise.resolve([]);
    promise.cancel = () => {};
    return promise;
  };
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    assert.equal(acquisitions, 1, "an unexpected empty batch ends the watch loop");
    assert.equal(instance.watchesCoverAll(), false, "lost watch coverage uses polling");
    const before = snapshots();
    calls.timers.find((timer) => timer.ms === 60_000).fn(cx);
    await settle();
    assert.equal(snapshots(), before + 1, "the fallback timer remains responsive");
  } finally {
    instance.close();
  }
});

test("repeated immediate nonempty watch results are bounded and keep timers responsive", async () => {
  const state = useHerdr({ readTextFile: () => JSON.stringify({ node: "/test/node" }) });
  let acquisitions = 0;
  state.watchFolder = (dir) => {
    acquisitions += 1;
    const promise = Promise.resolve([`${dir}/file-${acquisitions}.jsonl`]);
    promise.cancel = () => {};
    return promise;
  };
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    assert.ok(acquisitions > 0);
    assert.ok(acquisitions <= 8, `rearms stay bounded, saw ${acquisitions}`);
    assert.equal(instance.watchesCoverAll(), false, "runaway watch coverage falls back to polling");
    const before = snapshots();
    const debounce = calls.after.find((timer) => timer.ms === 2000 && !timer.cancelled);
    assert.ok(debounce, "the debounce timer still fires");
    debounce.fn();
    await settle();
    assert.equal(snapshots(), before + 1, "timers stay responsive after the bounded probe");
    const atClose = acquisitions;
    instance.close();
    await settle();
    assert.equal(acquisitions, atClose, "close stops further watch acquisition");
  } finally {
    instance.close();
  }
});

test("a watch change during a scan runs one follow-up refresh", async () => {
  const gate = Promise.withResolvers();
  let holdSnapshot = false;
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (_node, args) => {
      const reply = () => ({
        code: 0,
        stdout: JSON.stringify(presentationFor(savedSnapshot(), optionArgument(args), args[1])),
        stderr: "",
      });
      if (args[1] === "snapshot" && holdSnapshot) return gate.promise.then(reply);
      return reply();
    },
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    const before = snapshots();
    holdSnapshot = true;
    instance.refresh(cx);
    await settle();
    assert.equal(snapshots(), before + 1, "the scan is in flight");
    state.watches.at(-1).change(["/home/saved/during-scan.jsonl"]);
    await settle();
    const debounce = calls.after.find((timer) => timer.ms === 2000 && !timer.cancelled);
    assert.ok(debounce);
    debounce.fn();
    await settle();
    assert.equal(snapshots(), before + 1, "no overlapping scan starts while busy");
    holdSnapshot = false;
    gate.resolve();
    await settle();
    assert.equal(snapshots(), before + 2, "one follow-up scan runs after the scan completes");
    await settle();
    assert.equal(snapshots(), before + 2, "only one follow-up is queued");
  } finally {
    instance.close();
  }
});

test("a watch change during a save runs one follow-up refresh", async () => {
  const gate = Promise.withResolvers();
  let holdConfigure = false;
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (_node, args) => {
      const reply = () => ({
        code: 0,
        stdout: JSON.stringify(presentationFor(savedSnapshot(), optionArgument(args), args[1])),
        stderr: "",
      });
      if (args[1] === "configure" && holdConfigure) return gate.promise.then(reply);
      return reply();
    },
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    const before = snapshots();
    holdConfigure = true;
    instance.saveConfig(cx);
    await settle();
    assert.equal(instance.saving, true, "the save is in flight");
    state.watches.at(-1).change(["/home/saved/during-save.jsonl"]);
    await settle();
    const debounce = calls.after.find((timer) => timer.ms === 2000 && !timer.cancelled);
    assert.ok(debounce);
    debounce.fn();
    await settle();
    assert.equal(snapshots(), before, "no scan overlaps the save");
    holdConfigure = false;
    gate.resolve();
    await settle();
    assert.equal(snapshots(), before + 1, "one follow-up scan runs after the save completes");
    await settle();
    assert.equal(snapshots(), before + 1, "only one follow-up is queued");
  } finally {
    instance.close();
  }
});

test("excluded roots keep local polling fallback and dot-segment aliases are excluded", async () => {
  const snapshot = savedSnapshot();
  snapshot.config.sources = [
    {
      id: "saved", label: "Saved", adapter: "pi", enabled: true,
      roots: ["~/saved", "/home/saved/./nested/.."],
    },
    {
      id: "alias", label: "Alias", adapter: "pi", enabled: true,
      roots: ["/app/data/./insights", "/app/data//x/../insights"],
    },
  ];
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (_node, args) => ({
      code: 0,
      stdout: JSON.stringify(presentationFor(snapshot, optionArgument(args), args[1])),
      stderr: "",
    }),
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    const active = state.watches.filter((watch) => !watch.cancelled);
    assert.deepEqual(active.map((watch) => watch.dir), ["/home/saved"],
      "roots normalize lexically and data-dir aliases are never watched");
    assert.equal(instance.watchesCoverAll(), false,
      "an excluded enabled root keeps local polling fallback");
    const before = snapshots();
    calls.timers.find((timer) => timer.ms === 60_000).fn(cx);
    await settle();
    assert.equal(snapshots(), before + 1, "the timer still polls locally");
    await settle();
    assert.equal(snapshots(), before + 1, "collector writes cannot sustain extra refreshes");
  } finally {
    instance.close();
  }
});

test("pending visible catch-up survives a timer tick while a scan is busy", async () => {
  const gate = Promise.withResolvers();
  let holdSnapshot = false;
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (_node, args) => {
      const reply = () => ({
        code: 0,
        stdout: JSON.stringify(presentationFor(savedSnapshot(), optionArgument(args), args[1])),
        stderr: "",
      });
      if (args[1] === "snapshot" && holdSnapshot) return gate.promise.then(reply);
      return reply();
    },
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    const refreshTimer = calls.timers.find((timer) => timer.ms === 60_000);
    const before = snapshots();
    holdSnapshot = true;
    instance.refresh(cx);
    await settle();
    assert.equal(snapshots(), before + 1, "the scan is in flight");

    state.visible = false;
    refreshTimer.fn(cx);
    await settle();
    assert.equal(instance.refreshSkipped, true);
    state.visible = true;
    instance.render(cx);
    assert.equal(instance.refreshSkipped, true, "render defers catch-up while busy");
    refreshTimer.fn(cx);
    await settle();
    assert.equal(snapshots(), before + 1, "no overlapping scan starts");
    assert.equal(instance.refreshSkipped, true, "a visible timer tick preserves pending catch-up while busy");

    holdSnapshot = false;
    gate.resolve();
    await settle();
    assert.equal(snapshots(), before + 2, "one catch-up scan runs when the busy scan completes");
    await settle();
    assert.equal(snapshots(), before + 2, "only one catch-up runs");
  } finally {
    instance.close();
  }
});

test("a watch follow-up consumes pending catch-up without a duplicate refresh", async () => {
  const gate = Promise.withResolvers();
  let holdSnapshot = false;
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (_node, args) => {
      const reply = () => ({
        code: 0,
        stdout: JSON.stringify(presentationFor(savedSnapshot(), optionArgument(args), args[1])),
        stderr: "",
      });
      if (args[1] === "snapshot" && holdSnapshot) return gate.promise.then(reply);
      return reply();
    },
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  const snapshots = () => state.execCalls.filter((call) => call.args?.[1] === "snapshot").length;
  try {
    instance.init({}, cx);
    await settle();
    const refreshTimer = calls.timers.find((timer) => timer.ms === 60_000);
    const before = snapshots();
    holdSnapshot = true;
    instance.refresh(cx);
    await settle();

    state.visible = false;
    refreshTimer.fn(cx);
    await settle();
    state.visible = true;
    state.watches.at(-1).change(["/home/saved/duplicate.jsonl"]);
    await settle();
    const debounce = calls.after.find((timer) => timer.ms === 2000 && !timer.cancelled);
    assert.ok(debounce);
    calls.after.splice(calls.after.indexOf(debounce), 1);
    debounce.fn();
    await settle();
    assert.equal(instance.refreshSkipped, true);
    assert.equal(instance.watchRefreshPending, true);
    instance.render(cx);
    assert.equal(instance.refreshSkipped, true, "render defers catch-up while busy");

    holdSnapshot = false;
    gate.resolve();
    await settle();
    assert.equal(snapshots(), before + 2, "one follow-up refresh consumes both pending flags");
    assert.equal(instance.refreshSkipped, false);
    assert.equal(instance.watchRefreshPending, false);
    instance.render(cx);
    await settle();
    assert.equal(snapshots(), before + 2, "no duplicate catch-up refresh follows");
  } finally {
    instance.close();
  }
});

test("a watchdog timeout clears pending watch follow-up so later changes re-arm", async () => {
  const gate = Promise.withResolvers();
  let holdSnapshot = false;
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (_node, args) => {
      const reply = () => ({
        code: 0,
        stdout: JSON.stringify(presentationFor(savedSnapshot(), optionArgument(args), args[1])),
        stderr: "",
      });
      if (args[1] === "snapshot" && holdSnapshot) return gate.promise.then(reply);
      return reply();
    },
  });
  const { cx, calls } = liveCx();
  const instance = new Insights();
  try {
    instance.init({}, cx);
    await settle();
    holdSnapshot = true;
    instance.refresh(cx);
    await settle();
    state.watches.at(-1).change(["/home/saved/during-timeout.jsonl"]);
    await settle();
    const debounce = calls.after.find((timer) => timer.ms === 2000 && !timer.cancelled);
    assert.ok(debounce);
    calls.after.splice(calls.after.indexOf(debounce), 1);
    debounce.fn();
    await settle();
    assert.equal(instance.watchRefreshPending, true);

    const watchdog = calls.after.find((timer) => timer.ms === 35_000 && !timer.cancelled);
    assert.ok(watchdog);
    calls.after.splice(calls.after.indexOf(watchdog), 1);
    watchdog.fn();
    assert.equal(instance.loading, false);
    assert.equal(instance.watchRefreshPending, false, "the timeout clears pending watch follow-up");
    assert.equal(instance.refreshSkipped, false, "the timeout clears pending catch-up");

    state.watches.at(-1).change(["/home/saved/after-timeout.jsonl"]);
    await settle();
    assert.equal(calls.after.filter((timer) => timer.ms === 2000 && !timer.cancelled).length, 1,
      "later watch changes re-arm the debounce");
  } finally {
    holdSnapshot = false;
    gate.resolve();
    await settle();
    instance.close();
  }
});

test("mixed-case data-directory aliases and parents or children stay excluded on macOS", async () => {
  const snapshot = savedSnapshot();
  snapshot.config.sources = [{
    id: "saved",
    label: "Saved",
    adapter: "pi",
    enabled: true,
    roots: [
      "/Users/Me/Sessions",
      "/app/data",
      "/APP/data",
      "/app/data/insights/sub",
      "/APP/data/insights",
      "/app/data/insights/../../data/insights",
    ],
  }];
  const state = useHerdr({
    readTextFile: () => JSON.stringify({ node: "/test/node" }),
    execResult: (_node, args) => ({
      code: 0,
      stdout: JSON.stringify(presentationFor(snapshot, optionArgument(args), args[1])),
      stderr: "",
    }),
  });
  const { cx } = liveCx();
  const instance = new Insights();
  try {
    instance.init({}, cx);
    await settle();
    const active = state.watches.filter((watch) => !watch.cancelled);
    assert.deepEqual(active.map((watch) => watch.dir), ["/Users/Me/Sessions"],
      "only unrelated roots stay watchable, with the original path spelling");
    assert.equal(instance.watchesCoverAll(), false,
      "excluded data-dir aliases keep polling fallback");
  } finally {
    instance.close();
  }
});

test("a remote sync finishing hidden does not arm a continuation timer", async () => {
  const state = remoteHerdr({
    rows: "ok",
    scan: { status: "partial", processed: 4, total: 10 },
    machines: [{ name: "box", layout: "ready" }],
  });
  const exec = state.herdr.exec;
  const rowsGate = Promise.withResolvers();
  const rowsStarted = Promise.withResolvers();
  state.herdr.exec = async (...args) => {
    if (args[0] === "sh" && args[1]?.at(-1) === "rows") {
      rowsStarted.resolve();
      await rowsGate.promise;
    }
    return exec(...args);
  };
  const { cx, calls } = liveCx();
  const instance = new Insights();
  try {
    instance.init({}, cx);
    await rowsStarted.promise;
    state.visible = false;
    rowsGate.resolve();
    await settle();
    assert.equal(instance.refreshSkipped, true, "completed hidden remote work marks catch-up pending");
    assert.equal(instance.remote.get("box")?.timer ?? null, null,
      "no remote continuation timer is armed while hidden");
    assert.equal(calls.after.filter((timer) => timer.ms === 1000 && !timer.cancelled).length, 0,
      "no hidden continuation timer exists");
  } finally {
    rowsGate.resolve();
    instance.close();
  }
});
