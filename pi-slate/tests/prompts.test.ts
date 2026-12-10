import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  initTheme,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  getKeybindings,
  setKeybindings,
  visibleWidth,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { installPromptPicker } from "../extensions/pi-slate/prompts.ts";

type Picker = Component & Focusable & { handleInput(data: string): void };
type Factory = (tui: TUI, theme: Theme, kb: KeybindingsManager, done: (value?: unknown) => void) => Picker;
const theme = {
  fg: (name: string, text: string) => name === "border" ? `\x1b[34m${text}\x1b[39m`
    : name === "borderAccent" ? `\x1b[33m${text}\x1b[39m` : text,
  bold: (text: string) => text,
  style: (text: string, options: { bg?: unknown }) => options.bg === "selectedBg" ? `\x1b[46m${text}\x1b[49m` : text,
} satisfies Pick<Theme, "fg" | "bold" | "style">;

async function fixture(t: test.TestContext, files: Record<string, string>, kb = new KeybindingsManager(), chord?: string) {
  initTheme("dark", false);
  const dir = await mkdtemp(join(tmpdir(), "slate-prompts-"));
  const previous = getKeybindings();
  setKeybindings(kb);
  t.after(async () => { setKeybindings(previous); await rm(dir, { recursive: true, force: true }); });
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, `${name}.md`), content);
  let commands = Object.keys(files).map((name) => ({ name, source: "prompt", sourceInfo: { path: join(dir, `${name}.md`) } }));
  let handler!: (args: string, ctx: ExtensionContext) => Promise<void>;
  let shortcut: string | undefined;
  const pasted: string[] = [];
  const copied: string[] = [];
  const launches: { command: string; args: string[] }[] = [];
  let openerExitCode = 0;
  const notices: string[] = [];
  let opened = 0;
  const terminal = { rows: 30 };
  let shutdown = () => {};
  let interact: (picker: Picker, done: (value?: unknown) => void) => void = () => {};
  installPromptPicker({
    on: (event: string, handler: () => void) => { assert.equal(event, "session_shutdown"); shutdown = handler; },
    getCommands: () => commands,
    registerCommand: (_name: string, command: { handler: typeof handler }) => { handler = command.handler; },
    registerShortcut: (key: string) => { shortcut = key; },
    exec: async (command: string, args: string[]) => { launches.push({ command, args }); return { code: openerExitCode }; },
  } as unknown as ExtensionAPI, chord, async body => { copied.push(body); });
  const ctx = {
    mode: "tui",
    ui: {
      custom: (factory: Factory) => new Promise<unknown>((resolve) => {
        opened++;
        const picker = factory({ terminal, requestRender() {} } as TUI, theme as unknown as Theme, kb, resolve);
        picker.focused = true;
        interact(picker, resolve);
      }),
      pasteToEditor: (text: string) => pasted.push(text),
      notify: (text: string) => notices.push(text),
    },
  } as unknown as ExtensionContext;
  return {
    ctx, pasted, copied, launches, notices, terminal,
    failOpen: () => { openerExitCode = 1; },
    get opened() { return opened; },
    get shortcut() { return shortcut; },
    open: (context = ctx) => handler("", context),
    shutdown: () => shutdown(),
    interact: (next: typeof interact) => { interact = next; },
    commands: (next: typeof commands) => { commands = next; },
    path: (name: string) => join(dir, `${name}.md`),
  };
}

const textOf = (picker: Picker, width = 60) => stripVTControlCharacters(picker.render(width).join("\n"));

test("picker searches live bodies, strips frontmatter, and inserts only on confirmation", async (t) => {
  const f = await fixture(t, {
    review: "---\nname: Review code\ndescription: Inspect changes\n---\nReview ${1:-correctness}\nneedle",
    alpha: "---\nname: ''\n---\nOther body",
  });
  f.interact((picker) => {
    assert.ok(picker.render(60).join("\n").includes(CURSOR_MARKER));
    assert.match(textOf(picker), /alpha/);
    assert.match(textOf(picker), /Other body/);
    assert.doesNotMatch(textOf(picker), /Inspect changes/);
    picker.handleInput("NEEDLE");
    assert.match(textOf(picker), /Review code/);
    assert.doesNotMatch(textOf(picker), /alpha/);
    picker.handleInput("\r");
  });
  await f.open();
  assert.deepEqual(f.pasted, ["Review ${1:-correctness}\nneedle"]);
  await writeFile(f.path("review"), "---\nname: Revised\n---\nChanged body");
  f.interact((picker) => { picker.handleInput("Changed"); picker.handleInput("\r"); });
  await f.open();
  assert.equal(f.pasted.at(-1), "Changed body");
});

test("picker sorts names naturally and searches ids, names, and descriptions", async (t) => {
  const f = await fixture(t, {
    ten: "---\nname: Prompt 10\ndescription: Target\n---\nTen",
    two: "---\nname: Prompt 2\n---\nTwo",
  });
  for (const [query, expected] of [["", "Two"], ["TEN", "Ten"], ["prompt 10", "Ten"], ["target", "Ten"]]) {
    f.interact((picker) => { if (query) picker.handleInput(query); picker.handleInput("\r"); });
    await f.open();
    assert.equal(f.pasted.at(-1), expected);
  }
});

test("picker uses Slate's split frame and previews only the selected template", async (t) => {
  const body = "Preview body with \x1b[31mplain text\x1b[0m\n" + Array(24).fill("long line").join("\n");
  const f = await fixture(t, {
    first: "Opening template",
    second: `---\nname: Second template\ndescription: Explains the second template\n---\n${body}`,
  });
  f.interact(picker => {
    const initial = textOf(picker, 96);
    assert.match(initial, /^╭─+╮/u);
    assert.match(initial.split("\n")[1]!, /^│ Prompts +│$/u);
    assert.match(initial, /│ Search {2,}\x1b_pi:c\x07/u);
    assert.doesNotMatch(initial, /Search templates|Filter/u);
    assert.match(initial, /Templates 1\/2/u);
    assert.match(initial, /│ Opening template/u);
    assert.match(initial, /│ \/first/u);
    assert.match(initial, /── Preview/u);
    assert.match(initial, /› first.*│/u);
    assert.match(initial, /↑↓ +Scroll +Enter +Insert +· +← +Back +→ +Preview +· +o +Open +c +Copy +Esc +Close/u);
    assert.doesNotMatch(initial, /Preview body|Explains the second template/u);
    picker.handleInput("\x1b[B");
    const second = textOf(picker, 96);
    assert.match(second, /Templates 2\/2/u);
    assert.match(second, /› Second template.*│/u);
    assert.match(second, /Explains the second template/u);
    assert.match(second, /Preview body with plain text/u);
    assert.match(second, /│ …\s+│/u);
    assert.doesNotMatch(picker.render(96).join("\n"), /\x1b\[31m/u);
    assert.deepEqual(f.pasted, []);
    picker.handleInput("\r");
  });
  await f.open();
  assert.deepEqual(f.pasted, [body]);
});

test("previews render light markdown while insert and copy keep the raw template", async (t) => {
  const body = "# Heading\nUse **bold** and ${1:-x} $ARGUMENTS $2 $@\nplain";
  const f = await fixture(t, { md: `---\nname: Markdown\n---\n${body}` });
  f.interact(picker => {
    const list = textOf(picker, 96);
    assert.match(list, /Heading/u);
    assert.doesNotMatch(list, /# Heading|\*\*/u);
    assert.match(list, /Use bold and \$\{1:-x\} \$ARGUMENTS \$2 \$@/u);
    picker.handleInput("\x1b[C");
    const preview = textOf(picker, 96);
    assert.match(preview, /Heading/u);
    assert.doesNotMatch(preview, /# Heading|\*\*/u);
    assert.match(preview, /Use bold and \$\{1:-x\} \$ARGUMENTS \$2 \$@/u);
    picker.handleInput("\r");
  });
  await f.open();
  assert.deepEqual(f.pasted, [body]);
});

test("Right keeps the prompt name visible, arrows scroll it, and Left returns to search", async (t) => {
  const body = Array.from({ length: 35 }, (_, i) => `Excerpt line ${i + 1}`).join("\n") + "\nFinal sentinel";
  const f = await fixture(t, { a: `---\nname: Excerpt template\n---\n${body}`, b: "Other template" });
  f.interact(picker => {
    picker.handleInput("Excerpt");
    assert.match(textOf(picker, 96), /→.*Preview/u);
    assert.doesNotMatch(textOf(picker, 96), /Final sentinel/u);
    const footer = () => textOf(picker, 96).split("\n").find(line => /Esc +Close/u.test(line))!;
    const columns = (line: string) => ["Scroll", "Enter", "←", "→", "Open", "Esc"].map(key => line.indexOf(key));
    const listFooter = footer();
    picker.handleInput("\x1b[C");
    // Shared hints keep their columns when focus moves; only their labels change.
    assert.deepEqual(columns(footer()), columns(listFooter));
    assert.match(listFooter, /Close +│$/u);
    const focused = picker.render(96).join("\n");
    assert.match(focused, /^\x1b\[34m╭/u);
    assert.doesNotMatch(focused, /\x1b\[33m|\x1b_pi:(?:c|fc)\x07/u);
    assert.doesNotMatch(focused, /\x1b\[46mExcerpt template/u);
    assert.match(focused, /│ \x1b\[39mExcerpt template/u);
    assert.match(textOf(picker, 96), /│ Excerpt template +1–13 \/ 36 ↓/u);
    assert.match(textOf(picker, 96), /↑↓ +Scroll +Enter +Insert +· +← +Back +→ +Preview +· +o +Open +c +Copy +Esc +Close +│$/mu);
    picker.handleInput("\x1b[6~");
    assert.match(textOf(picker, 96), /Excerpt template +1–13 \/ 36 ↓/u);
    picker.handleInput("\x1b[B");
    assert.match(textOf(picker, 96), /Excerpt template +2–14 \/ 36 ↓/u);
    for (let i = 0; i < 36; i++) picker.handleInput("\x1b[B");
    assert.match(textOf(picker, 96), /Excerpt template +24–36 \/ 36/u);
    assert.match(textOf(picker, 96), /Final sentinel/u);
    picker.handleInput("\x1b[5~");
    assert.match(textOf(picker, 96), /Final sentinel/u);
    picker.handleInput("\x1b[A");
    assert.doesNotMatch(textOf(picker, 96), /Final sentinel/u);
    picker.handleInput("\x1b[D");
    assert.ok(picker.render(96).join("\n").includes(CURSOR_MARKER));
    assert.match(textOf(picker, 96), /Search {2,}Excerpt/u);
    assert.match(textOf(picker, 96), /Templates 1\/1/u);
    assert.deepEqual(f.pasted, []);
    picker.handleInput("\x1b[C");
    f.terminal.rows = 7;
    textOf(picker, 20);
    for (let i = 0; i < 36; i++) picker.handleInput("\x1b[B");
    assert.match(textOf(picker, 20), /Final sentinel/u);
    picker.handleInput("\r");
  });
  await f.open();
  assert.deepEqual(f.pasted, [body]);
});

test("Open launches the selected file, Copy writes the body, and neither changes the composer", async (t) => {
  const name = "copy or open";
  const body = "Read ${1}\nSecond line";
  const f = await fixture(t, { other: "Another template", [name]: `---\ndescription: Metadata\n---\n${body}` });
  for (const key of ["c", "o", "o"]) {
    f.interact(picker => {
      picker.handleInput(name); // These letters remain ordinary text while search owns focus.
      assert.match(textOf(picker, 96), /Templates 1\/1/u);
      picker.handleInput("\x1b[C");
      assert.match(textOf(picker, 96), /Enter +Insert +·.*· +o +Open +c +Copy/u);
      picker.handleInput(key);
    });
    await f.open();
    if (key === "o") f.failOpen();
  }
  assert.deepEqual(f.copied, [body]);
  assert.equal(f.launches.length, 2);
  if (process.platform === "win32") {
    const { command, args } = f.launches[0]!;
    assert.equal(command, "powershell.exe");
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    assert.match(script, /Invoke-Item -LiteralPath/u);
    assert.ok(script.includes(Buffer.from(f.path(name), "utf16le").toString("base64")));
  } else {
    assert.deepEqual(f.launches[0], { command: process.platform === "darwin" ? "open" : "xdg-open", args: [f.path(name)] });
  }
  assert.deepEqual(f.notices, ["Copied prompt text", `Could not open ${name} in the default app`]);
  assert.deepEqual(f.pasted, []);
});

test("picker stacks before compacting and still filters with spaces in tight terminals", async (t) => {
  const f = await fixture(t, { a: "First body", b: "Second body" });
  f.interact(picker => {
    assert.match(textOf(picker, 48), /─{40,} +│/u);
    assert.match(textOf(picker, 48), /First body/u);
    f.terminal.rows = 7;
    picker.handleInput("Second");
    picker.handleInput(" ");
    picker.handleInput("body");
    assert.match(textOf(picker, 32), /Second body/u);
    assert.match(textOf(picker, 32), /› b/u);
    assert.equal(picker.render(32).length, 5);
    assert.ok(picker.render(32).join("\n").includes(CURSOR_MARKER));
    picker.handleInput("\r");
  });
  await f.open();
  assert.deepEqual(f.pasted, ["Second body"]);
});

test("picker closes without changing the editor on Escape or Ctrl+C", async (t) => {
  const f = await fixture(t, { example: "Body" });
  for (const key of ["\x1b", "\x03"]) {
    f.interact((picker) => picker.handleInput(key));
    await f.open();
  }
  assert.deepEqual(f.pasted, []);
});

test("picker respects remapped selection keys", async (t) => {
  const f = await fixture(t, { a: "First", b: "Second" }, new KeybindingsManager({
    "tui.select.down": "ctrl+n",
    "tui.select.confirm": "ctrl+y",
    "tui.select.cancel": "ctrl+q",
  }));
  f.interact((picker, done) => {
    picker.handleInput("\x0e");
    picker.handleInput("\x19");
    done(undefined); // Keep a broken routing implementation from hanging the test.
  });
  await f.open();
  assert.deepEqual(f.pasted, ["Second"]);
  f.interact((picker) => picker.handleInput("\x11"));
  await f.open();
  assert.equal(f.pasted.length, 1);
});

test("unreadable prompts are reported without hiding readable templates", async (t) => {
  const f = await fixture(t, { good: "Readable", missing: "Deleted" });
  await rm(f.path("missing"));
  f.interact((picker) => { assert.match(textOf(picker), /good/); picker.handleInput("\r"); });
  await f.open();
  assert.deepEqual(f.pasted, ["Readable"]);
  assert.match(f.notices.join("\n"), /1.*prompt/i);
});

test("no templates or all unreadable templates produce a notice, not an empty modal", async (t) => {
  const f = await fixture(t, { gone: "Deleted" });
  f.interact((_picker, done) => done(undefined));
  await rm(f.path("gone"));
  await f.open();
  f.commands([]);
  await f.open();
  assert.equal(f.opened, 0);
  assert.ok(f.notices.length >= 2);
});

test("picker is terminal-only and suppresses repeated opens until dismissal", async (t) => {
  const f = await fixture(t, { example: "Body" });
  f.interact((picker) => picker.handleInput("\x1b"));
  for (const mode of ["rpc", "json", "print"] as const) {
    f.ctx.mode = mode;
    await f.open();
  }
  assert.equal(f.opened, 0);
  f.ctx.mode = "tui";
  f.interact((picker) => picker.handleInput("\x1b"));
  await Promise.all([f.open(), f.open()]);
  assert.equal(f.opened, 1);
  await f.open();
  assert.equal(f.opened, 2);
});

test("picker rows fit narrow widths including no matches and multiline names", async (t) => {
  const f = await fixture(t, { example: "---\nname: |\n  First line\n  Second line\n---\nBody" });
  f.interact((picker) => {
    for (const width of [1, 3, 12, 20, 60]) {
      for (const line of picker.render(width)) {
        assert.ok(visibleWidth(line) <= width, `${width}: ${JSON.stringify(line)}`);
        assert.ok(!line.includes("\n"));
      }
    }
    picker.handleInput("not found");
    assert.match(textOf(picker, 96), /No matching prompts/u);
    // Insert stays in place but muted; Enter below must not insert anything.
    assert.match(textOf(picker, 96), /Enter +Insert/u);
    for (const line of picker.render(12)) assert.ok(visibleWidth(line) <= 12);
    picker.handleInput("\r");
    picker.handleInput("\x1b");
  });
  await f.open();
  assert.deepEqual(f.pasted, []);
});

test("picker reads only prompt commands and uses the current resource list", async (t) => {
  const f = await fixture(t, { template: "Body", extension: "Not a template" });
  f.commands([
    { name: "template", source: "prompt", sourceInfo: { path: f.path("template") } },
    { name: "extension", source: "extension", sourceInfo: { path: f.path("extension") } },
    { name: "skill", source: "skill", sourceInfo: { path: f.path("extension") } },
  ]);
  f.interact((picker) => {
    assert.match(textOf(picker), /template/);
    assert.doesNotMatch(textOf(picker), /extension|skill/);
    picker.handleInput("\x1b");
  });
  await f.open();
  f.commands([]);
  await f.open();
  assert.equal(f.opened, 1);
});

test("optional prompt shortcut registers only when configured", async (t) => {
  const unset = await fixture(t, { example: "Body" });
  assert.equal(unset.shortcut, undefined);
  const bound = await fixture(t, { example: "Body" }, new KeybindingsManager(), "ctrl+alt+.");
  assert.equal(bound.shortcut, "ctrl+alt+.");
});

test("picker can reopen after a failed custom UI interaction", async (t) => {
  const f = await fixture(t, { example: "Body" });
  f.interact(() => { throw new Error("UI closed"); });
  await assert.rejects(f.open(), /UI closed/);
  f.interact((picker) => picker.handleInput("\x1b"));
  await f.open();
  assert.equal(f.opened, 2);
});

for (const guarded of [false, true]) {
  for (const missing of [false, true]) {
    test(`shutdown cancels pending prompt reads: guarded=${guarded}, missing=${missing}`, async t => {
      const f = await fixture(t, { example: "Body" });
      f.interact((_picker, done) => done(undefined));
      if (missing) await rm(f.path("example"));
      let stale = false;
      const ctx = guarded ? new Proxy(f.ctx, { get(target, key, receiver) {
        if (stale) throw new Error("This extension ctx is stale");
        return Reflect.get(target, key, receiver);
      } }) : f.ctx;
      const pending = f.open(ctx);
      f.shutdown(); stale = true;
      await pending;
      assert.equal(f.opened, 0);
      assert.deepEqual(f.notices, []);
      assert.deepEqual(f.pasted, []);
    });
  }

  test(`shutdown prevents a pending prompt choice from reaching the next editor: guarded=${guarded}`, async t => {
    const f = await fixture(t, { example: "Body" });
    let stale = false, picker!: Picker, opened!: () => void;
    const ready = new Promise<void>(resolve => { opened = resolve; });
    const ctx = guarded ? new Proxy(f.ctx, { get(target, key, receiver) {
      if (stale) throw new Error("This extension ctx is stale");
      return Reflect.get(target, key, receiver);
    } }) : f.ctx;
    f.interact(component => { picker = component; opened(); });
    const pending = f.open(ctx);
    await ready;
    f.shutdown(); stale = true;
    picker.handleInput("\r");
    await pending;
    assert.deepEqual(f.pasted, []);
    f.interact(picker => picker.handleInput("\r"));
    await f.open();
    assert.deepEqual(f.pasted, ["Body"], "replacement picker can open normally");
  });
}
