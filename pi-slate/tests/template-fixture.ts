import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  initTheme,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  setKeybindings,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { installTemplatePicker } from "../extensions/pi-slate/template-picker.ts";

export type Picker = Component & Focusable & { handleInput(data: string): void };
type Factory = (tui: TUI, theme: Theme, kb: KeybindingsManager, done: (value?: unknown) => void) => Picker;
const theme = {
  fg: (name: string, text: string) => name === "border" ? `\x1b[34m${text}\x1b[39m`
    : name === "borderAccent" ? `\x1b[33m${text}\x1b[39m` : text,
  bold: (text: string) => text,
  style: (text: string, options: { bg?: unknown }) => options.bg === "selectedBg" ? `\x1b[46m${text}\x1b[49m` : text,
} satisfies Pick<Theme, "fg" | "bold" | "style">;

export async function templateFixture(t: TestContext, files: Record<string, string>, kb = new KeybindingsManager(), chord?: string, source: "prompt" | "skill" = "prompt") {
  initTheme("dark", false);
  const dir = await mkdtemp(join(tmpdir(), "slate-prompts-"));
  const previous = getKeybindings();
  setKeybindings(kb);
  t.after(async () => { setKeybindings(previous); await rm(dir, { recursive: true, force: true }); });
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, `${name}.md`), content);
  let commands: { name: string; source: string; sourceInfo: { path: string } }[] = Object.keys(files).map((name) => ({ name, source, sourceInfo: { path: join(dir, `${name}.md`) } }));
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
  installTemplatePicker({
    on: (event: string, handler: () => void) => { assert.equal(event, "session_shutdown"); shutdown = handler; },
    getCommands: () => commands,
    registerCommand: (name: string, command: { handler: typeof handler }) => { assert.equal(name, `${source}s`); handler = command.handler; },
    registerShortcut: (key: string) => { shortcut = key; },
    exec: async (command: string, args: string[]) => { launches.push({ command, args }); return { code: openerExitCode }; },
  } as unknown as ExtensionAPI, source, chord, async body => { copied.push(body); });
  const ctx = {
    mode: "tui",
    ui: {
      custom: (factory: Factory, options: { overlayOptions?: { width?: number } }) => new Promise<unknown>((resolve) => {
        assert.equal(options.overlayOptions?.width, 96);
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
