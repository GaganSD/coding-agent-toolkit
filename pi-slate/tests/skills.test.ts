import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initTheme, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, setKeybindings, stripTerminalSequences, type Component, type Focusable, type TUI } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { installSkillPicker } from "../extensions/pi-slate/skills.ts";

type Picker = Component & Focusable & { handleInput(data: string): void };
type Factory = (tui: TUI, theme: Theme, kb: KeybindingsManager, done: (value?: unknown) => void) => Picker;
const theme = {
  fg: (_name: string, text: string) => text,
  bold: (text: string) => text,
  style: (text: string) => text,
} satisfies Pick<Theme, "fg" | "bold" | "style">;
const body = "# Grilling guide\nHeat the **\x1b[31mgrill\x1b[0m** before cooking.\nUse a thermometer to check doneness.";

async function fixture(t: test.TestContext) {
  initTheme("dark", false);
  const dir = await mkdtemp(join(tmpdir(), "slate-skills-"));
  const kb = new KeybindingsManager(), previous = getKeybindings();
  setKeybindings(kb);
  t.after(async () => { setKeybindings(previous); await rm(dir, { recursive: true, force: true }); });
  const skillDir = join(dir, "grilling");
  const skillPath = join(skillDir, "SKILL.md");
  const breadDir = join(dir, "baking");
  const otherPath = join(dir, "other.md");
  await mkdir(skillDir);
  await mkdir(breadDir);
  await writeFile(skillPath, `---\nname: Grilling\ndescription: Cook over live heat.\n---\n${body}`);
  await writeFile(join(breadDir, "SKILL.md"), "---\nname: Sourdough\n---\nFeed your starter.");
  await writeFile(otherPath, "Not a skill");
  const commands = [
    { name: "skill:grilling", source: "skill", sourceInfo: { path: skillPath } },
    { name: "skill:baking", source: "skill", sourceInfo: { path: join(breadDir, "SKILL.md") } },
    { name: "example-prompt", source: "prompt", sourceInfo: { path: otherPath } },
    { name: "example-extension", source: "extension", sourceInfo: { path: otherPath } },
  ];
  let handler!: (args: string, ctx: ExtensionContext) => Promise<void>;
  const pasted: string[] = [], copied: string[] = [], notices: string[] = [];
  const launches: { command: string; args: string[] }[] = [];
  let interact!: (picker: Picker) => void;
  installSkillPicker({
    on: () => {},
    getCommands: () => commands,
    registerCommand: (name: string, command: { handler: typeof handler }) => {
      assert.equal(name, "skills");
      handler = command.handler;
    },
    exec: async (command: string, args: string[]) => { launches.push({ command, args }); return { code: 0 }; },
  } as unknown as ExtensionAPI, undefined, async text => { copied.push(text); });
  const ctx = {
    mode: "tui",
    ui: {
      custom: (factory: Factory, options: { overlayOptions?: { width?: number } }) => new Promise<unknown>(resolve => {
        assert.equal(options.overlayOptions?.width, 96);
        const picker = factory({ terminal: { rows: 18 }, requestRender() {} } as TUI, theme as unknown as Theme, kb, resolve);
        picker.focused = true;
        interact(picker);
      }),
      pasteToEditor: (text: string) => pasted.push(text),
      notify: (text: string) => notices.push(text),
    },
  } as unknown as ExtensionContext;
  return {
    commands, skillPath, pasted, copied, notices, launches,
    open: (next?: typeof interact) => {
      interact = next ?? (() => assert.fail("Unexpected picker"));
      return handler("", ctx);
    },
  };
}

const textOf = (picker: Picker) => stripTerminalSequences(picker.render(96).join("\n"));
const footer = /↑↓ +Scroll +Enter +Insert +· +← +Back +→ +Preview +· +o +Open +c +Copy +Esc +Close/u;

test("skill picker lists only skill commands and shares the split overlay", async t => {
  const f = await fixture(t);
  await f.open(picker => {
    const list = textOf(picker);
    assert.match(list.split("\n")[1]!, /^│ Skills +│$/u);
    assert.match(list, /Skills 1\/2/u);
    assert.match(list, /› Grilling/u);
    assert.match(list, /Sourdough/u);
    assert.match(list, /\/skill:grilling/u);
    assert.match(list, /Cook over live heat\./u);
    assert.match(list, /── Preview/u);
    assert.match(list, /Grilling guide/u);
    assert.ok(!picker.render(96).join("\n").includes("\x1b[31m"));
    assert.doesNotMatch(list, /example-prompt|example-extension|Not a skill|# Grilling guide|\*\*grill/u);
    assert.match(list, footer);
    assert.ok(picker.render(96).join("\n").includes(CURSOR_MARKER));
    picker.handleInput("\x1b[C");
    const preview = textOf(picker);
    assert.match(preview, /Grilling +1–3 \/ 3/u);
    assert.match(preview, /Heat the grill before cooking\./u);
    assert.ok(!picker.render(96).join("\n").includes("\x1b[31m"));
    assert.match(preview, footer);
    assert.ok(!picker.render(96).join("\n").includes(CURSOR_MARKER));
    if (process.env.SLATE_SKILLS_SNAPSHOTS === "1") {
      console.log(`List focus (96 columns):\n${list}\nPreview focus (96 columns):\n${preview}`);
    }
    picker.handleInput("\x1b");
  });
});

test("Enter inserts the skill command and a trailing space, not the body", async t => {
  const f = await fixture(t);
  await f.open(picker => {
    picker.handleInput("DONENESS");
    assert.match(textOf(picker), /Skills 1\/1/u);
    picker.handleInput("\r");
  });
  assert.deepEqual(f.pasted, ["/skill:grilling "]);
  await f.open(picker => {
    picker.handleInput("\x1b[B");
    picker.handleInput("\r");
  });
  assert.deepEqual(f.pasted, ["/skill:grilling ", "/skill:baking "]);
});

test("Open launches SKILL.md and Copy writes its body without frontmatter", async t => {
  const f = await fixture(t);
  for (const key of ["o", "c"]) {
    await f.open(picker => { picker.handleInput("\x1b[C"); picker.handleInput(key); });
  }
  assert.deepEqual(f.pasted, []);
  assert.deepEqual(f.copied, [body]);
  assert.deepEqual(f.notices, ["Copied skill text"]);
  assert.equal(f.launches.length, 1);
  const { command, args } = f.launches[0]!;
  if (process.platform === "win32") {
    assert.equal(command, "powershell.exe");
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    assert.match(script, /Invoke-Item -LiteralPath/u);
    assert.ok(script.includes(Buffer.from(f.skillPath, "utf16le").toString("base64")));
  } else {
    assert.equal(command, process.platform === "darwin" ? "open" : "xdg-open");
    assert.deepEqual(args, [f.skillPath]);
  }
});

test("a catalogue without skill commands notifies instead of opening the picker", async t => {
  const f = await fixture(t);
  f.commands.splice(0, 2);
  await f.open();
  assert.deepEqual(f.notices, ["No readable skills. Add skills and run /reload."]);
});
