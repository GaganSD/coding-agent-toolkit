import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { copyToClipboard, parseFrontmatter, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Input, isKeyRelease, isKeyRepeat, matchesKey, visibleWidth, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { aligned, cycle, focusRow, footerHints, moveAction, panelAction, priorityLines, selectionKeys, type PanelAction, groupedHints } from "./panel-focus.ts";
import { compactPicker, fit, framedPicker, pickerBody, pickerGeometry, PICKER_OVERLAY, sectionRow, viewport } from "./picker-frame.ts";
import { openExternalArgs } from "./bug.ts";
import { shortcutLabel } from "./shortcuts.ts";

type Prompt = {
  id: string;
  name?: string;
  description?: string;
  content: string;
  path: string;
};

type PromptChoice = { action: "insert" | "open" | "copy"; prompt: Prompt };

function openPromptArgs(path: string) {
  if (process.platform !== "win32") return openExternalArgs(path);
  // Do not interpolate file paths into cmd.exe (it expands %variables% even in quotes).
  const encodedPath = Buffer.from(path, "utf16le").toString("base64");
  const script = `Invoke-Item -LiteralPath ([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedPath}'))) -ErrorAction Stop`;
  return { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")] };
}

const pickString = (value: unknown): string | undefined => {
  const text = typeof value === "string" ? value.trim() : undefined;
  return text || undefined;
};

const parsePrompt = (path: string, source: string): Prompt => {
  const { frontmatter, body } = parseFrontmatter(source);

  return {
    id: basename(path, ".md").replace(/^prompt:/, ""),
    path,
    name: pickString(frontmatter.name)?.replace(/[\r\n]+/g, " "),
    description: pickString(frontmatter.description),
    content: body,
  };
};

const loadPrompt =
  (read: typeof readFile) =>
  async (path: string): Promise<Prompt> => {
    const source = await read(path, "utf8");
    return parsePrompt(resolve(path), source);
  };

const loadPrompts = async (pi: ExtensionAPI, ctx: ExtensionContext, active: () => boolean): Promise<Prompt[]> => {
  const paths = pi
    .getCommands()
    .filter((command) => command.source === ("prompt" as const))
    .map((command) => command.sourceInfo.path);

  const settled = await Promise.allSettled(paths.map((path) => loadPrompt(readFile)(path)));

  if (!active()) return [];
  const skipped = settled.filter((result) => result.status === "rejected").length;
  if (skipped > 0) ctx.ui.notify(`Skipped ${skipped} unreadable prompt template${skipped === 1 ? "" : "s"}.`, "warning");
  return settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
    .sort((left, right) => (left.name || left.id).localeCompare(right.name || right.id, undefined, {
      numeric: true,
      sensitivity: "base",
    }));
};

const filterPrompts = (prompts: Prompt[]) => (query: string) => {
  const searchText = query.trim().toLowerCase();

  return prompts.filter((prompt) =>
    [prompt.id, prompt.name, prompt.description, prompt.content].some((field) =>
      field?.toLowerCase().includes(searchText),
    ),
  );
};

// Templates are shown as plain text; formatting and control bytes never reach the TUI.
const displayText = (text: string) => stripVTControlCharacters(text)
  .replace(/\r\n?/gu, "\n").replace(/\t/gu, "  ").replace(/\p{Cc}/gu, char => char === "\n" ? char : "");
const oneLine = (text: string) => displayText(text).replace(/\s+/gu, " ").trim();
const promptLabel = (prompt: Prompt) => oneLine(prompt.name ?? "") || oneLine(prompt.id);
// Wider than other pickers so the grouped footer keeps its labels on one row.
const PROMPTS_OVERLAY = { ...PICKER_OVERLAY, overlayOptions: { ...PICKER_OVERLAY.overlayOptions, width: 96 } } as const;
const argument = /(\$\{[^}]*\}|\$ARGUMENTS\b|\$[1-9]|\$@)/gu;
const markdownLine = (th: Theme, source: string) => {
  const heading = /^(#{1,6})(?!#)\s*(.*)$/u.exec(source);
  const body = heading ? heading[2]! : source;
  return body.split("**").map((part, index) => {
    const bold = !!heading || index % 2 === 1;
    return part.split(argument).map((text, piece) => !text ? ""
      : piece % 2 ? th.fg("accent", bold ? th.bold(text) : text)
        : th.fg("text", bold ? th.bold(text) : text)).join("");
  }).join("");
};
const wrapMarkdown = (th: Theme, text: string, columns: number) =>
  text.split("\n").flatMap(line => wrapTextWithAnsi(markdownLine(th, line), Math.max(1, columns)));

function renderDetails(th: Theme, prompt: Prompt, columns: number, rows: number): string[] {
  const lines = [th.style(promptLabel(prompt), { fg: "accent", bold: true })];
  lines.push(th.fg("dim", `/${oneLine(prompt.id)}`));
  const description = oneLine(prompt.description?.slice(0, 500) ?? "");
  const descriptionLines = description ? wrapTextWithAnsi(description, columns) : [];
  const maxDescription = Math.max(0, Math.min(3, rows - lines.length - 3));
  lines.push(...descriptionLines.slice(0, maxDescription).map((line, i) => th.fg("text",
    i === maxDescription - 1 && i + 1 < descriptionLines.length ? `${line}…` : line)));
  if (rows - lines.length >= 3) lines.push("");
  if (rows - lines.length >= 2) lines.push(sectionRow(th, "Preview"));

  const slots = rows - lines.length;
  if (slots > 0) {
    // Bound the work per render even when the template is very large.
    const limit = columns * (slots + 1) * 4;
    const snippet = displayText(prompt.content.slice(0, limit));
    const preview = snippet.trim() ? wrapMarkdown(th, snippet, columns) : [th.fg("text", "Empty template")];
    const clipped = preview.length > slots || prompt.content.length > limit;
    lines.push(...preview.slice(0, clipped && slots > 1 ? slots - 1 : slots));
    if (clipped && slots > 1) lines.push(th.fg("dim", "…"));
  }
  return compactPicker(lines, columns, rows);
}

const openPromptsOverlay =
  (prompts: Prompt[]) =>
  async (ctx: ExtensionContext): Promise<PromptChoice | undefined> => {
    return await ctx.ui.custom<PromptChoice | undefined>(
      (tui, theme, keybindings, done) => {
        // Pi supplies the live theme proxy, including the palette selected by Slate.
        const search = new Input({ prompt: "" });
        const controls = selectionKeys(keybindings);
        const confirm = keybindings.getKeys("tui.select.confirm").map(shortcutLabel).join("/") || "—";
        const filter = filterPrompts(prompts);
        let matches = prompts;
        let selected = 0;
        let closed = false;
        let focused = false;
        let previewFocused = false;
        let scroll = 0;
        let maxScroll = 0;
        let wrapped: { prompt: Prompt; columns: number; theme: Theme; lines: string[] } | undefined;
        const focusPreview = (value: boolean) => {
          previewFocused = value;
          search.focused = focused && !value;
          if (value) scroll = 0;
        };
        const scrollBy = (step: number) => { scroll = Math.max(0, Math.min(maxScroll, scroll + step)); };
        const finish = (value?: PromptChoice) => { closed = true; done(value); };
        const choose = (action: PromptChoice["action"]) => {
          const prompt = matches[selected];
          if (prompt) finish({ action, prompt });
        };
        const close = panelAction(controls.cancel, "Close", 7, controls.matchesCancel, () => finish());
        const move = { ...moveAction(controls, 0, step => { if (matches.length) selected = cycle(selected, step, matches.length); }, true), label: "Scroll" };
        const openPreview = panelAction("→", "Preview", 1, data => matchesKey(data, "right"), () => focusPreview(true));
        const backToSearch = panelAction("←", "Back", 6, data => matchesKey(data, "left"), () => focusPreview(false));
        const scrollLines = { ...moveAction(controls, 5, scrollBy, true), label: "Scroll" };
        // Unlike settings pickers, Space belongs to the search box by default.
        const insert = panelAction(confirm, "Insert", 2, data => keybindings.matches(data, "tui.select.confirm"), () => choose("insert"));
        const open = panelAction("o", "Open", 3, data => matchesKey(data, "o"), () => choose("open"));
        const copy = panelAction("c", "Copy", 4, data => matchesKey(data, "c"), () => choose("copy"));
        const previewFooter = [insert, open, copy, scrollLines, backToSearch, close];
        const actions = () => previewFocused ? previewFooter
          : [close, move, ...(matches[selected] ? [openPreview, insert] : [])];
        const preview = (prompt: Prompt, columns: number, rows: number) => {
          if (!wrapped || wrapped.prompt !== prompt || wrapped.columns !== columns || wrapped.theme !== theme) {
            const body = displayText(prompt.content);
            wrapped = { prompt, columns, theme, lines: body.trim() ? wrapMarkdown(theme, body, Math.max(1, columns)) : [theme.fg("text", "Empty template")] };
          }
          const { lines } = wrapped;
          const showHeading = rows >= 2;
          const showBlank = rows >= 3;
          const page = Math.max(1, rows - Number(showHeading) - Number(showBlank));
          maxScroll = Math.max(0, lines.length - page);
          scrollBy(0);
          const more = scroll + page < lines.length;
          const range = `${scroll + 1}–${Math.min(scroll + page, lines.length)} / ${lines.length}${more ? " ↓" : ""}`;
          const name = theme.style(promptLabel(prompt), { fg: "accent", bold: true });
          const header = aligned(name, theme.fg("muted", range), columns, 2, visibleWidth(range));
          return compactPicker([...(showHeading ? [header] : []), ...(showBlank ? [""] : []),
            ...compactPicker(lines.slice(scroll, scroll + page), columns, page)], columns, rows);
        };

        const render = (width: number) => {
          const { height, tiny, inner, bodyHeight } = pickerGeometry(width, tui.terminal.rows);
          const prompt = matches[selected];
          const footerActions = previewFocused ? previewFooter : actions().filter(action => action !== move || matches.length > 1);
          const searchLine = (columns: number) => {
            const label = columns >= 9 ? "Search  " : "";
            const fieldWidth = Math.max(0, columns - visibleWidth(label));
            if (previewFocused) {
              const value = stripVTControlCharacters(fit(displayText(search.getValue()), fieldWidth));
              const field = value + " ".repeat(Math.max(0, fieldWidth - visibleWidth(value)));
              return theme.fg("muted", label) + theme.style(field, { fg: "muted", bg: "userMessageBg" });
            }
            const rendered = search.render(fieldWidth)[0] ?? "";
            const field = rendered + " ".repeat(Math.max(0, fieldWidth - visibleWidth(rendered)));
            return theme.fg("accent", label) + theme.style(field, { bg: "userMessageBg" });
          };
          const row = (columns: number, index: number) => {
            const label = promptLabel(matches[index]!);
            const current = index === selected;
            return focusRow(theme, previewFocused && !current ? theme.fg("muted", label) : label, current, !previewFocused, columns);
          };
          const empty = theme.fg("muted", "No matching prompts");
          if (tiny) {
            if (previewFocused && prompt) {
              const footer = height >= 4 ? [footerHints(theme, footerActions, width)] : [];
              return [...preview(prompt, width, height - footer.length), ...compactPicker(footer, width, footer.length)];
            }
            return compactPicker(priorityLines([
              { text: theme.bold("Prompts"), priority: 1 },
              { text: searchLine(width), priority: 5 },
              { text: prompt ? row(width, selected) : empty, priority: 4 },
              { text: footerHints(theme, footerActions, width), priority: 3 },
            ], height), width, height);
          }
          const list = (columns: number, rows: number) => [searchLine(columns), ...viewport(theme, "Templates",
            selected, matches.length, selected, matches.length || 1, columns, rows - 1,
            index => prompt ? row(columns, index) : empty)];
          const detail = (columns: number, rows: number) => !prompt ? compactPicker([theme.fg("muted", "Try another search.")], columns, rows)
            : previewFocused ? preview(prompt, columns, rows) : renderDetails(theme, prompt, columns, rows);
          // Every hint keeps its place in both panes; the ones that do nothing here are muted.
          const on = (action: PanelAction, active: boolean) => ({ action, active });
          const hints = groupedHints(theme, [
            [on(previewFocused ? scrollLines : move, previewFocused || matches.length > 1), on(insert, !!prompt)],
            [on(backToSearch, previewFocused), on(openPreview, !previewFocused && !!prompt)],
            [on(open, previewFocused), on(copy, previewFocused)],
          ], close, inner);
          return framedPicker(theme, width, "Prompts", pickerBody(theme, width, inner, bodyHeight, list, detail, 0.3),
            ["", hints, ""]);
        };

        const handleInput = (data: string) => {
          if (closed || isKeyRelease(data)) return;
          if (matchesKey(data, "ctrl+c")) { finish(); return; }
          const action = actions().find(candidate => candidate.matches(data));
          if (action) {
            if (!isKeyRepeat(data) || action.repeatable) action.run(data);
          } else if (!previewFocused) {
            const before = search.getValue();
            search.handleInput(data);
            if (search.getValue() !== before) { matches = filter(search.getValue()); selected = 0; }
          }
          if (!closed) tui.requestRender();
        };

        return {
          render,
          invalidate: () => search.invalidate(),
          handleInput,

          get focused() {
            return focused;
          },
          set focused(value: boolean) {
            focused = value;
            search.focused = value && !previewFocused;
          },
        };
      },
      PROMPTS_OVERLAY,
    );

  };

export const installPromptPicker = (pi: ExtensionAPI, shortcut?: string, copy = copyToClipboard): void => {
  let open = false;
  let generation = 0;
  pi.on("session_shutdown", () => { generation += 1; open = false; });
  const handler = async (ctx: ExtensionContext): Promise<void> => {
    if (ctx.mode !== "tui" || open) return;
    const owner = generation;
    const active = (): boolean => {
      if (owner !== generation) return false;
      try { return ctx.mode === "tui"; } catch { return false; }
    };
    open = true;
    try {
      const prompts = await loadPrompts(pi, ctx, active);
      if (!active()) return;
      if (prompts.length === 0) {
        ctx.ui.notify("No readable prompt templates. Add templates and run /reload.", "info");
        return;
      }
      const choice = await openPromptsOverlay(prompts)(ctx);
      if (!choice || !active()) return;
      const { action, prompt } = choice;
      if (action === "insert") {
        ctx.ui.pasteToEditor(prompt.content);
      } else if (action === "copy") {
        try {
          await copy(prompt.content);
        } catch {
          if (active()) ctx.ui.notify("Could not copy prompt text", "error");
          return;
        }
        if (active()) ctx.ui.notify("Copied prompt text", "info");
      } else {
        const { command, args } = openPromptArgs(prompt.path);
        const opened = await pi.exec(command, args, { timeout: 5000 }).then(result => result.code === 0, () => false);
        if (!opened && active()) ctx.ui.notify(`Could not open ${oneLine(prompt.id)} in the default app`, "error");
      }
    } finally {
      if (owner === generation) open = false;
    }
  };

  pi.registerCommand("prompts", {
    description: "Pick a prompt",
    handler: async (_args, ctx) => handler(ctx),
  });
  if (shortcut) pi.registerShortcut(shortcut as KeyId, { description: "Pick a prompt", handler });
};
