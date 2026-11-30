import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, setKeybindings, visibleWidth, TuiAltScreen, type TUI, type Terminal, type Focusable, type Component } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { InspectView, attach, type InspectActions } from "../src/inspect.ts";
import { HumanState, stateLabel } from "../src/presentation.ts";
import { SubagentWidget } from "../src/ui.ts";
import { readConversation } from "../src/conversation.ts";
import type { RunRecord } from "../src/types.ts";
import { until } from "./helpers.ts";

initTheme("dark");
const theme = { fg: (_color: string, text: string) => text } as Theme;
function record(id = "opaque-run-uuid", state: RunRecord["state"] = "running"): RunRecord {
  return { id, owner: "parent-session-uuid", agent: "worker", mode: "inspect", cwd: "/workspace", workspace: "/workspace", model: "fixture/worker",
    thinking: "low", task: "A useful human task", state, startedAt: new Date(0).toISOString(), elapsedMs: 0,
    metadataPath: `/evidence/${id}/run.json`, sessionId: "native-session-uuid", pid: 999999 };
}
function terminal() {
  let focused: (Component & Partial<Focusable>) | undefined;
  const screen = { rows: 24, columns: 80 };
  return { terminal: screen, resize(rows: number) { screen.rows = rows; }, requestRender() {},
    setFocus(next: Component & Partial<Focusable>) { if (focused) focused.focused = false; focused = next; next.focused = true; }, getFocusedComponent: () => focused ?? null,
  } as unknown as TUI & { resize(rows: number): void; getFocusedComponent(): Component | null };
}
function harness(initial = record()) {
  let current = initial;
  const listeners = new Set<() => void>();
  const replies: { id: string; requestId: string; text: string }[] = [], steers: string[] = [];
  let stops = 0;
  const resumes: string[] = [];
  const actions: InspectActions = {
    status: () => current, preview: () => ["Recent readable message"], live: () => [current],
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async reply(id, requestId, text) { replies.push({ id, requestId, text }); },
    async resume(id) { resumes.push(id); },
    async steer(_id, text) { steers.push(text); return "queued"; },
    async stop() { stops++; },
  };
  return { actions, replies, steers, resumes, get stops() { return stops; }, get listeners() { return listeners.size; },
    update(next: RunRecord) { current = next; for (const fn of listeners) fn(); } };
}
function type(view: InspectView, text: string) { for (const character of text) view.handleInput(character === "\n" ? "\x1b[13;2u" : character); }
function action(view: InspectView, index: number) { view.handleInput("\t"); view.handleInput("\t"); for (let i = 0; i < index; i++) view.handleInput("\x1b[C"); view.handleInput("\r"); }
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

test("the package's full-viewport overlay leaves focus to Pi and restores the original editor", async () => {
  const tty = { columns: 80, rows: 24, write() {}, start() {}, stop() {}, hideCursor() {}, showCursor() {} } as unknown as Terminal;
  const tui = new TuiAltScreen(tty);
  const editor = { focused: false, render: () => ["custom editor"], invalidate() {} };
  tui.setLayoutRoot(editor); tui.setFocus(editor);
  const h = harness();
  const ctx = { ui: {
    setWidget() { assert.fail("threads must not use a host widget slot"); },
    async custom(factory: (tui: TUI, theme: Theme, keys: unknown, done: () => void) => InspectView,
      options: { overlay?: boolean; overlayOptions: Parameters<TUI["showOverlay"]>[1] }) {
      assert.equal(options.overlay, true);
      assert.equal(options.overlayOptions?.width, "100%");
      assert.equal(options.overlayOptions?.maxHeight, "100%");
      // Same ordering as Pi showExtensionCustom: factory first, then showOverlay.
      const view = factory(tui, theme, undefined, () => tui.hideOverlay());
      assert.equal(editor.focused, true, "factory must not replace the overlay restore target");
      tui.showOverlay(view, options.overlayOptions);
      assert.equal(view.focused, true);
      view.handleInput("\x1b");
      assert.equal(editor.focused, true, "SDK must restore the original custom editor");
    },
  } } as unknown as import("@earendil-works/pi-coding-agent").ExtensionContext;
  await attach(ctx, record().id, h.actions);
  assert.equal(h.listeners, 0);
});

test("settling the selected row selects the remaining worker without renumbering it", () => {
  const opened: string[] = [];
  const a = record("a"), b = record("b"), tui = terminal();
  const editor = { render: () => ["main editor"], invalidate() {}, focused: false };
  tui.setFocus(editor);
  const widget = new SubagentWidget(tui, theme, id => opened.push(id));
  widget.update([a, b], false); widget.focusRoster("a");
  assert.match(widget.render(80).join("\n"), /Worker 1/);
  const done = { ...a, state: "completed" as const, endedAt: new Date(1).toISOString() };
  widget.update([done, b], false);
  const remaining = widget.render(80).join("\n");
  assert.doesNotMatch(remaining, /Worker 1/);
  assert.match(remaining, /Worker 2/);
  widget.handleInput("\r");
  assert.deepEqual(opened, ["b"]);
  widget.update([done, { ...b, state: "completed" }], false);
  assert.equal(tui.getFocusedComponent(), editor, "settling the last row returns focus to the editor");
  assert.doesNotMatch(widget.render(80).join("\n"), /Worker/);
});

test("Down focuses and selects without activating; Enter and Space activate exact IDs; typing returns intact to editor", () => {
  const opened: string[] = [], returned: (string | undefined)[] = [];
  const a = record("a"), b = record("b"), state = new HumanState();
  const widget = new SubagentWidget(terminal(), theme, id => opened.push(id), state, data => returned.push(data));
  widget.update([a, b], false); widget.focusRoster(); widget.handleInput("\x1b[B");
  assert.equal(opened.length, 0); assert.equal(state.selected, "b");
  widget.handleInput("\r"); assert.equal(opened.at(-1), "b");
  widget.focusRoster("a"); widget.handleInput(" "); assert.equal(opened.at(-1), "a");
  widget.focusRoster("b"); widget.handleInput("\x1b[32u"); assert.equal(opened.at(-1), "b", "Kitty space must activate");
  widget.handleInput("z"); assert.equal(returned.at(-1), "z"); assert.equal(state.selected, undefined);
  widget.focusRoster("a"); widget.handleInput("\x1b[A"); assert.equal(returned.at(-1), undefined);
});

test("idle roster stays bounded and lists only live rows", () => {
  const live = Array.from({ length: 4 }, (_, i) => ({ ...record(`live-${i}`), task: `Live task ${i}` }));
  const unread = Array.from({ length: 28 }, (_, i) => ({ ...record(`done-${i}`, "completed"), endedAt: new Date(i + 1).toISOString(), task: `Settled task ${i}` }));
  const runs = [...unread, ...live];
  const opened: string[] = [];
  const tui = terminal();
  const editor = { render: () => ["MAIN EDITOR"], invalidate() {}, focused: true, handleInput() {} };
  tui.setFocus(editor);
  const widget = new SubagentWidget(tui, theme, id => opened.push(id));
  widget.update(runs, false);
  const idle = widget.render(80);
  assert(idle.length <= 10, `idle roster must leave the editor usable, got ${idle.length} lines`);
  for (const task of ["Live task 0", "Live task 1", "Live task 2", "Live task 3"]) {
    assert(idle.some(line => line.includes(task)), task);
  }
  assert.match(idle[0]!, /4 live/);
  assert.doesNotMatch(idle.join("\n"), /unread|Settled task/);
  widget.focusRoster(unread[27]!.id);
  assert.doesNotMatch(widget.render(80).join("\n"), /Settled task/);
  widget.focusRoster(live[2]!.id);
  const painted = widget.render(80);
  const row = painted.findIndex(line => line.includes("Live task 2"));
  assert(row > 0, "focused window must paint the selected live row");
  widget.handleMouse({ type: "click", button: "left", x: 0, y: row, screenX: 0, screenY: 0, width: 80, height: painted.length, shift: false, alt: false, ctrl: false, clickCount: 2 });
  assert.equal(opened.at(-1), live[2]!.id);
  const focusedId = live[0]!.id;
  widget.focusRoster(focusedId);
  widget.update([...unread, { ...live[1]!, state: "completed", endedAt: new Date(100).toISOString() }, live[0]!, live[2]!, live[3]!], false);
  assert.equal(widget.state.selected, focusedId, "completion must not reorder the focused selection");
});

test("thread Space/arrows edit, Tab changes focus, Esc returns; per-run drafts survive switching", () => {
  const h = harness(), state = new HumanState(); let closed = 0;
  const view = new InspectView(terminal(), theme, record().id, h.actions, () => closed++, state);
  type(view, "hello world"); view.handleInput("\x1b[D"); type(view, "!");
  assert.equal(state.draft(record()).text, "hello worl!d");
  view.handleInput("\t"); view.handleInput(" "); assert.equal(state.draft(record()).text, "hello worl!d");
  view.handleInput("\x1b"); assert.equal(closed, 1); assert.equal(h.listeners, 0);
  const reopened = new InspectView(terminal(), theme, record().id, h.actions, () => {}, state);
  assert(reopened.render(80).join("\n").includes("hello worl!d")); reopened.dispose();
});

test("failed steering retains the exact draft and sends no reply", async t => {
  const h = harness(), state = new HumanState();
  h.actions.steer = async () => { throw new Error("delivery failed"); };
  const view = new InspectView(terminal(), theme, record().id, h.actions, () => {}, state); t.after(() => view.dispose());
  type(view, "retain this"); view.handleInput("\r"); await tick();
  assert.equal(state.draft(record()).text, "retain this"); assert.equal(h.replies.length, 0);
  assert(view.render(100).join("\n").includes("delivery failed"));
});

test("a stale question cannot consume a draft intended for an earlier question", async t => {
  const first = { ...record(), question: { id: "question-one", message: "First question?" } };
  const h = harness(first), state = new HumanState();
  const view = new InspectView(terminal(), theme, first.id, h.actions, () => {}, state); t.after(() => view.dispose());
  type(view, "answer one"); h.update({ ...first, question: { id: "question-two", message: "Second question?" } });
  view.handleInput("\r"); await tick();
  assert.equal(h.replies.length, 0); assert.equal(h.steers.length, 0); assert.equal(state.draft(first).text, "answer one");
  assert(view.render(100).join("\n").includes("Question changed"));
  view.handleInput("\x15"); type(view, "answer two"); view.handleInput("\r"); await tick();
  assert.equal(h.replies[0]?.requestId, "question-two"); assert.equal(h.replies[0]?.id, first.id);
  assert.equal(state.draft(first).text, "");
});

test("success clears only its submitted revision; typing while sending is retained", async t => {
  const h = harness(), state = new HumanState(); let delivered!: () => void;
  h.actions.steer = () => new Promise(resolve => { delivered = () => resolve("queued"); });
  const view = new InspectView(terminal(), theme, record().id, h.actions, () => {}, state); t.after(() => view.dispose());
  type(view, "first"); view.handleInput("\r"); view.handleInput("\x15"); type(view, "next");
  delivered(); await tick(); assert.equal(state.draft(record()).text, "next");
});

test("Stop stays available during an in-flight send and requires separate confirmation", async t => {
  const h = harness(), state = new HumanState(); let delivered!: () => void;
  h.actions.steer = () => new Promise(resolve => { delivered = () => resolve("queued"); });
  const view = new InspectView(terminal(), theme, record().id, h.actions, () => {}, state); t.after(() => view.dispose());
  type(view, "still sending"); view.handleInput("\r"); action(view, 5);
  assert.equal(h.stops, 0); view.handleInput("\r"); await tick(); assert.equal(h.stops, 1);
  delivered(); await tick();
});

function failedRecord(eligible: boolean): RunRecord {
  return { ...record("failed-run", "failed"), endedAt: new Date(1).toISOString(),
    resume: { eligible, attempts: 0, maxAttempts: 3, kind: "transient_provider" } };
}

test("Resume appears only for eligible failed runs and requires separate confirmation", async t => {
  const eligible = failedRecord(true);
  const h = harness(eligible), view = new InspectView(terminal(), theme, eligible.id, h.actions, () => {}); t.after(() => view.dispose());
  assert.equal(stateLabel(eligible), "Failed · resumable");
  const painted = view.render(140).join("\n");
  assert(painted.includes("[Resume]"));
  // Settled records open in the transcript zone: one Tab reaches actions.
  const resumeAction = () => { view.handleInput("\t"); for (let i = 0; i < 6; i++) view.handleInput("\x1b[C"); view.handleInput("\r"); };
  resumeAction();
  assert(view.render(140).join("\n").includes("0 of 3 resumes used"));
  assert.equal(h.resumes.length, 0);
  assert(view.render(140).join("\n").includes("Enter confirms"));
  view.handleInput("\x1b");
  assert(view.render(140).join("\n").includes("Resume cancelled"));
  // The actions zone and index survive an Esc cancel: Enter re-arms, Enter confirms.
  view.handleInput("\r"); view.handleInput("\r"); await tick();
  assert.deepEqual(h.resumes, [eligible.id]);
  const ineligible = failedRecord(false);
  const other = new InspectView(terminal(), theme, ineligible.id, harness(ineligible).actions, () => {}); t.after(() => other.dispose());
  assert(!other.render(140).join("\n").includes("[Resume]"));
  assert.equal(stateLabel(ineligible), "Failed");
});

test("a Resume click that becomes stale before confirmation sends no request", async t => {
  const eligible = failedRecord(true);
  const h = harness(eligible), view = new InspectView(terminal(), theme, eligible.id, h.actions, () => {}); t.after(() => view.dispose());
  view.handleInput("\t"); for (let i = 0; i < 6; i++) view.handleInput("\x1b[C"); view.handleInput("\r");
  h.update({ ...eligible, state: "starting" });
  view.handleInput("\r"); await tick();
  assert.equal(h.resumes.length, 0);
  assert(view.render(140).join("\n").includes("Resume unavailable"));
});

test("completion does not clear an unsent draft, close the selected thread or permit late input", async t => {
  const h = harness(), state = new HumanState(); let closed = 0;
  const view = new InspectView(terminal(), theme, record().id, h.actions, () => closed++, state); t.after(() => view.dispose());
  type(view, "unsent"); h.update({ ...record(), state: "completed", endedAt: new Date(1).toISOString() });
  view.handleInput("\r"); await tick(); assert.equal(h.steers.length, 0); assert.equal(closed, 0);
  assert.equal(state.draft(record()).text, "unsent"); assert(view.render(100).join("\n").includes("Finished · report saved"));
});

test("normal headers contain no execution identifiers; Details exposes diagnostics on demand", () => {
  const h = harness(), view = new InspectView(terminal(), theme, record().id, h.actions, () => {});
  const normal = view.render(120).join("\n");
  for (const hidden of [record().id, record().sessionId!, "/evidence", "999999"]) assert(!normal.includes(hidden));
  action(view, 1);
  const details = view.render(120).join("\n");
  for (const shown of [record().id, record().sessionId!, "/evidence", "999999"]) assert(details.includes(shown));
  view.dispose();
});

test("thread wraps Unicode and long replies across narrow/resized viewports without terminal injection", () => {
  const first = { ...record(), question: { id: "question", message: "界".repeat(400) + "\x1b]52;c;attack\x07\u202e" } };
  const h = harness(first), tui = terminal(), view = new InspectView(tui, theme, first.id, h.actions, () => {});
  type(view, "a retained reply");
  for (const width of [1, 8, 20, 60, 120]) for (const rows of [4, 12, 30]) {
    tui.resize(rows);
    const lines = view.render(width); assert.equal(lines.length, rows);
    assert(lines.every(line => visibleWidth(line) <= width));
    assert(!lines.some(line => line.includes("\x1b]52") || line.includes("\u202e")));
  }
  view.dispose();
});

test("conversation reads are asynchronous bounded pages, recover torn tails, and strip terminal controls", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "subagent-conversation-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "thread.jsonl");
  const line = (text: string, role = "assistant") => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });
  await writeFile(file, Array.from({ length: 300 }, (_, i) => line(`message ${i}`)).join("\n") + "\n" + '{"type":"message"');
  const latest = await readConversation(file);
  assert.equal(latest.messages.length, 128); assert.equal(latest.messages.at(-1)?.text, "message 299");
  assert.equal(latest.omitted, true); assert(latest.before! > 0);
  const older = await readConversation(file, latest.before);
  assert.equal(older.messages.at(-1)?.text, "message 171");
  await writeFile(file, line("oversized " + "x".repeat(100000)) + "\n" + line("\x1b]52;c;attack\x07\u202e safe") + "\n");
  const bounded = await readConversation(file); assert.equal(bounded.messages.length, 1); assert.equal(bounded.omitted, true);
  assert(!bounded.messages[0]!.text.includes("\x1b") && !bounded.messages[0]!.text.includes("\u202e"));
  await writeFile(file, line("only " + "y".repeat(100000)) + "\n");
  const giant = await readConversation(file);
  assert.equal(giant.messages.length, 0);
  assert.equal(giant.omitted, true);
  assert.notEqual(giant.before, (await stat(file)).size, "an empty page must not re-offer the same end offset");
  if (giant.before !== undefined) {
    const older = await readConversation(file, giant.before);
    assert.notEqual(older.before, giant.before);
  }
});

test("Older pages and unsent drafts survive reopening; live status never silently advances a history page", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "subagent-history-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "thread.jsonl");
  await writeFile(file, Array.from({ length: 300 }, (_, i) => JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `message ${i}` }] } })).join("\n") + "\n");
  const run = { ...record(), sessionPath: file }, h = harness(run), state = new HumanState();
  const view = new InspectView(terminal(), theme, run.id, h.actions, () => {}, state); t.after(() => view.dispose());
  await until(() => view.render(80).join("\n").includes("message 299"));
  type(view, "retain this draft"); action(view, 3);
  await until(() => view.render(80).join("\n").includes("message 171"));
  view.dispose();
  const reopened = new InspectView(terminal(), theme, run.id, h.actions, () => {}, state); t.after(() => reopened.dispose());
  h.update({ ...run, elapsedMs: 200 });
  await until(() => reopened.render(80).join("\n").includes("message 171"));
  assert.equal(state.draft(run).text, "retain this draft"); assert(!reopened.render(80).join("\n").includes("message 299"));
});

test("conversation renders native markdown instead of raw markers; tool output stays clamped", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "subagent-markdown-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "thread.jsonl");
  const entry = (role: string, text: string) => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });
  await writeFile(file, entry("assistant", "# Plan\n\n**bold** step\n\n- one\n- two") + "\n"
    + entry("toolResult", Array.from({ length: 8 }, (_, i) => `tool line ${i}`).join("\n")) + "\n");
  const run = { ...record(), sessionPath: file }, h = harness(run), tui = terminal(); tui.resize(40);
  const view = new InspectView(tui, theme, run.id, h.actions, () => {}, new HumanState()); t.after(() => view.dispose());
  await until(() => stripVTControlCharacters(view.render(80).join("\n")).includes("bold step"));
  const painted = stripVTControlCharacters(view.render(80).join("\n"));
  assert(!painted.includes("**bold**") && !painted.includes("# Plan"), "markdown markers are rendered, not shown raw");
  assert(painted.includes("Plan") && painted.includes("one"));
  assert(painted.includes("tool line 0") && !painted.includes("tool line 7"));
  action(view, 2);
  assert(view.render(80).join("\n").includes("tool line 7"), "Tools expands the clamped output");
  view.dispose();
});

test("invalidate re-renders cached markdown with the new theme", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "subagent-theme-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "thread.jsonl");
  await writeFile(file, JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "# Plan\n\nbody" }] } }) + "\n");
  const run = { ...record(), sessionPath: file }, h = harness(run);
  const view = new InspectView(terminal(), theme, run.id, h.actions, () => {}, new HumanState()); t.after(() => view.dispose());
  await until(() => view.render(80).join("\n").includes("Plan"));
  const before = view.render(80).join("\n");
  initTheme("light"); t.after(() => initTheme("dark"));
  view.invalidate();
  const painted = view.render(80).join("\n");
  assert.notEqual(painted, before, "cached markdown colors do not survive theme invalidation");
  assert.equal(stripVTControlCharacters(painted), stripVTControlCharacters(before));
  view.dispose();
});

test("constructing or failing to open a thread does not mark a completed worker read", async () => {
  const done = { ...record("done", "completed"), endedAt: new Date(1).toISOString() };
  const constructed = harness(done);
  const state = new HumanState();
  const tui = terminal();
  const view = new InspectView(tui, theme, done.id, constructed.actions, () => {}, state);
  assert.equal(state.unread(done), true);
  view.render(80);
  assert.equal(state.unread(done), true, "constructing and painting without focus cannot mark read");
  const dialog = { render: () => ["dialog"], invalidate() {} };
  tui.setFocus(view); tui.setFocus(dialog);
  view.render(80);
  assert.equal(state.unread(done), true, "foreign-dialog focus cannot mark read");
  view.dispose();
  const failed = harness(done);
  const unread = new HumanState();
  const ctx = {
    ui: {
      async custom() { throw new Error("overlay failed"); },
    },
  } as unknown as import("@earendil-works/pi-coding-agent").ExtensionContext;
  await assert.rejects(attach(ctx, done.id, failed.actions, unread), /overlay failed/);
  assert.equal(unread.unread(done), true);
  assert.equal(failed.listeners, 0);
});

test("Kitty space activates thread action buttons", () => {
  const h = harness();
  let closed = 0;
  const view = new InspectView(terminal(), theme, record().id, h.actions, () => closed++);
  view.handleInput("\t"); view.handleInput("\t");
  view.handleInput("\x1b[32u");
  assert.equal(closed, 1);
  view.dispose();
});

test("unknown custom editors restore their original focused component without an editor replacement", () => {
  const tui = terminal(), inputs: string[] = [], editor = { render: () => ["original"], invalidate() {}, focused: false, handleInput(data: string) { inputs.push(data); } };
  tui.setFocus(editor);
  const widget = new SubagentWidget(tui, theme, () => {}); widget.update([record()], false);
  widget.focusRoster(); widget.handleInput("z");
  assert.equal(editor.focused, true); assert.equal(inputs[0], "z");
});

test("restoring an existing latest-page reading position never adds the whole freshly loaded page", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "subagent-scroll-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "thread.jsonl");
  await writeFile(file, JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n") }] } }) + "\n");
  const run = { ...record(), sessionPath: file }, h = harness(run), state = new HumanState();
  const view = new InspectView(terminal(), theme, run.id, h.actions, () => {}, state); t.after(() => view.dispose());
  await until(() => view.render(80).join("\n").includes("line 79"));
  view.handleInput("\x1b[5~");
  const reading = view.render(80).join("\n");
  assert(!reading.includes("line 79"));
  view.dispose();
  const reopened = new InspectView(terminal(), theme, run.id, h.actions, () => {}, state); t.after(() => reopened.dispose());
  await until(() => reopened.render(80).join("\n") === reading);
  for (let i = 0; i < 100; i++) reopened.handleInput("\x1b[5~");
  assert.match(reopened.render(80).join("\n"), /line 0\b/, "scrolling clamps at the actual top");
});

test("configured cursorDown pages the roster instead of bouncing back to the editor", t => {
  const previous = getKeybindings();
  setKeybindings(new KeybindingsManager({ "tui.editor.cursorDown": "ctrl+n" }));
  t.after(() => setKeybindings(previous));
  const returned: Array<string | undefined> = [];
  const runs = Array.from({ length: 12 }, (_, i) => record(`id-${i}`));
  const widget = new SubagentWidget(terminal(), theme, () => {}, new HumanState(), data => returned.push(data));
  widget.update(runs, false);
  widget.focusRoster(runs[0]!.id);
  widget.handleInput("\x0e");
  assert.equal(widget.state.selected, runs[1]!.id);
  assert.equal(returned.length, 0, "the handoff key must keep navigating the roster");
  widget.handleInput("\x1b[6~");
  assert.equal(widget.state.selected, runs[9]!.id);
});

test("thread header shows live tool activity; truncated action clicks hit the painted button", () => {
  const busy = { ...record(), currentTool: "bash" };
  const h = harness(busy);
  let closed = 0;
  const view = new InspectView(terminal(), theme, busy.id, h.actions, () => closed++);
  assert.match(view.render(80).join("\n"), /bash/);
  const lines = view.render(22);
  const actionsRow = lines.findIndex(line => line.includes("[Back]"));
  assert(actionsRow >= 0);
  const click = { type: "click" as const, button: "left" as const, y: actionsRow, screenY: actionsRow,
    width: 22, height: 24, shift: false, alt: false, ctrl: false, clickCount: 1 };
  view.handleMouse({ ...click, x: 50, screenX: 50 });
  assert.equal(closed, 0, "a click past the truncated actions row must not activate a clipped button");
  view.handleMouse({ ...click, x: 1, screenX: 1 });
  assert.equal(closed, 1, "a visible button is still clickable after truncation");
});
