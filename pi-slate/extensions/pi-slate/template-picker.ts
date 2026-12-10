import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { copyToClipboard, parseFrontmatter, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Input, isKeyRelease, isKeyRepeat, matchesKey, visibleWidth, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { aligned, cycle, focusRow, footerHints, moveAction, panelAction, priorityLines, selectionKeys, type PanelAction, groupedHints } from "./panel-focus.ts";
import { compactPicker, fit, framedPicker, pickerBody, pickerGeometry, PICKER_OVERLAY, sectionRow, viewport } from "./picker-frame.ts";
import { openExternalArgs } from "./bug.ts";
import { shortcutLabel } from "./shortcuts.ts";

type Template = {
  id: string;
  name?: string;
  description?: string;
  content: string;
  path: string;
};

type TemplateChoice = { action: "insert" | "open" | "copy"; template: Template };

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

type PickerOptions = {
  source: "prompt" | "skill";
  title: string;
  heading: string;
  unreadable: string;
  emptyCatalogue: string;
  emptyBody: string;
  id: (path: string, commandName: string) => string;
  insertText: (template: Template) => string;
};

const loadTemplates = async (pi: ExtensionAPI, ctx: ExtensionContext, active: () => boolean, options: PickerOptions): Promise<Template[]> => {
  const commands = pi.getCommands().filter(command => command.source === options.source);
  const settled = await Promise.allSettled(commands.map(async command => {
    const path = command.sourceInfo.path;
    const { frontmatter, body } = parseFrontmatter(await readFile(path, "utf8"));
    const fullPath = resolve(path);
    return {
      id: options.id(fullPath, command.name),
      path: fullPath,
      name: pickString(frontmatter.name)?.replace(/[\r\n]+/g, " "),
      description: pickString(frontmatter.description),
      content: body,
    };
  }));

  if (!active()) return [];
  const skipped = settled.filter((result) => result.status === "rejected").length;
  if (skipped > 0) ctx.ui.notify(`Skipped ${skipped} unreadable ${options.unreadable}${skipped === 1 ? "" : "s"}.`, "warning");
  return settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
    .sort((left, right) => (left.name || left.id).localeCompare(right.name || right.id, undefined, {
      numeric: true,
      sensitivity: "base",
    }));
};

const filterTemplates = (templates: Template[]) => (query: string) => {
  const searchText = query.trim().toLowerCase();

  return templates.filter((template) =>
    [template.id, template.name, template.description, template.content].some((field) =>
      field?.toLowerCase().includes(searchText),
    ),
  );
};

// Templates are shown as plain text; formatting and control bytes never reach the TUI.
const displayText = (text: string) => stripVTControlCharacters(text)
  .replace(/\r\n?/gu, "\n").replace(/\t/gu, "  ").replace(/\p{Cc}/gu, char => char === "\n" ? char : "");
const oneLine = (text: string) => displayText(text).replace(/\s+/gu, " ").trim();
const templateLabel = (template: Template) => oneLine(template.name ?? "") || oneLine(template.id);
// Wider than other pickers so the grouped footer keeps its labels on one row.
const TEMPLATE_OVERLAY = { ...PICKER_OVERLAY, overlayOptions: { ...PICKER_OVERLAY.overlayOptions, width: 96 } } as const;
const argument = /(\$\{[^}]*\}|\$ARGUMENTS\b|\$[1-9]|\$@)/gu;
const markdownLine = (th: Theme, source: string, literal: boolean) => {
  const heading = !literal && /^(#{1,6})(?!#)\s*(.*)$/u.exec(source);
  const body = heading ? heading[2]! : source;
  return (literal ? [body] : body.split(/(?<![\\*])\*\*((?!\s)[^*]+?(?<!\s))\*\*(?!\*)/u)).map((part, index) => {
    const bold = !!heading || index % 2 === 1;
    return part.split(argument).map((text, piece) => !text ? ""
      : piece % 2 ? th.fg("accent", bold ? th.bold(text) : text)
        : th.fg("text", bold ? th.bold(text) : text)).join("");
  }).join("");
};
const wrapMarkdown = (th: Theme, text: string, columns: number) => {
  let fence: string | undefined;
  return text.split("\n").flatMap(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    const literal = !!(fence || marker);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
    }
    return wrapTextWithAnsi(markdownLine(th, line, literal), Math.max(1, columns));
  });
};

function renderDetails(th: Theme, template: Template, columns: number, rows: number, emptyBody: string): string[] {
  const lines = [th.style(templateLabel(template), { fg: "accent", bold: true })];
  lines.push(th.fg("dim", `/${oneLine(template.id)}`));
  const description = oneLine(template.description?.slice(0, 500) ?? "");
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
    const snippet = displayText(template.content.slice(0, limit));
    const preview = snippet.trim() ? wrapMarkdown(th, snippet, columns) : [th.fg("text", emptyBody)];
    const clipped = preview.length > slots || template.content.length > limit;
    lines.push(...preview.slice(0, clipped && slots > 1 ? slots - 1 : slots));
    if (clipped && slots > 1) lines.push(th.fg("dim", "…"));
  }
  return compactPicker(lines, columns, rows);
}

const openTemplateOverlay =
  (templates: Template[], options: PickerOptions) =>
  async (ctx: ExtensionContext): Promise<TemplateChoice | undefined> => {
    return await ctx.ui.custom<TemplateChoice | undefined>(
      (tui, theme, keybindings, done) => {
        // Pi supplies the live theme proxy, including the palette selected by Slate.
        const search = new Input({ prompt: "" });
        const controls = selectionKeys(keybindings);
        const confirm = keybindings.getKeys("tui.select.confirm").map(shortcutLabel).join("/") || "—";
        const filter = filterTemplates(templates);
        let matches = templates;
        let selected = 0;
        let closed = false;
        let focused = false;
        let previewFocused = false;
        let scroll = 0;
        let maxScroll = 0;
        let wrapped: { template: Template; columns: number; theme: Theme; lines: string[] } | undefined;
        const focusPreview = (value: boolean) => {
          previewFocused = value;
          search.focused = focused && !value;
          if (value) scroll = 0;
        };
        const scrollBy = (step: number) => { scroll = Math.max(0, Math.min(maxScroll, scroll + step)); };
        const finish = (value?: TemplateChoice) => { closed = true; done(value); };
        const choose = (action: TemplateChoice["action"]) => {
          const template = matches[selected];
          if (template) finish({ action, template });
        };
        const close = panelAction(controls.cancel, "Close", 7, controls.matchesCancel, () => finish());
        const move = { ...moveAction(controls, 0, step => { if (matches.length) selected = cycle(selected, step, matches.length); }, true), label: "Scroll" };
        const openPreview = panelAction(controls.paneForward.label, "Preview", 1, controls.paneForward.matches, () => focusPreview(true));
        const backToSearch = panelAction(controls.paneBack.label, "Back", 6, controls.paneBack.matches, () => focusPreview(false));
        const scrollLines = { ...moveAction(controls, 5, scrollBy, true), label: "Scroll" };
        // Unlike settings pickers, Space belongs to the search box by default.
        const insert = panelAction(confirm, "Insert", 2, data => keybindings.matches(data, "tui.select.confirm"), () => choose("insert"));
        const open = panelAction("o", "Open", 3, data => matchesKey(data, "o"), () => choose("open"));
        const copy = panelAction("c", "Copy", 4, data => matchesKey(data, "c"), () => choose("copy"));
        const previewFooter = [insert, open, copy, scrollLines, backToSearch, close];
        // Close and movement win over Insert so a remapped cancel key never inserts.
        const actions = () => previewFocused ? [close, scrollLines, insert, open, copy, backToSearch]
          : [close, move, ...(matches[selected] ? [openPreview, insert] : [])];
        const preview = (template: Template, columns: number, rows: number) => {
          if (!wrapped || wrapped.template !== template || wrapped.columns !== columns || wrapped.theme !== theme) {
            const body = displayText(template.content);
            wrapped = { template, columns, theme, lines: body.trim() ? wrapMarkdown(theme, body, Math.max(1, columns)) : [theme.fg("text", options.emptyBody)] };
          }
          const { lines } = wrapped;
          const showHeading = rows >= 2;
          const showBlank = rows >= 3;
          const page = Math.max(1, rows - Number(showHeading) - Number(showBlank));
          maxScroll = Math.max(0, lines.length - page);
          scrollBy(0);
          const more = scroll + page < lines.length;
          const range = `${scroll + 1}–${Math.min(scroll + page, lines.length)} / ${lines.length}${more ? " ↓" : ""}`;
          const name = theme.style(templateLabel(template), { fg: "accent", bold: true });
          const header = aligned(name, theme.fg("muted", range), columns, 2, visibleWidth(range));
          return compactPicker([...(showHeading ? [header] : []), ...(showBlank ? [""] : []),
            ...compactPicker(lines.slice(scroll, scroll + page), columns, page)], columns, rows);
        };

        const render = (width: number) => {
          const { height, tiny, inner, bodyHeight } = pickerGeometry(width, tui.terminal.rows);
          const template = matches[selected];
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
            const label = templateLabel(matches[index]!);
            const current = index === selected;
            return focusRow(theme, previewFocused && !current ? theme.fg("muted", label) : label, current, !previewFocused, columns);
          };
          const empty = theme.fg("muted", `No matching ${options.source}s`);
          if (tiny) {
            if (previewFocused && template) {
              const footer = height >= 4 ? [footerHints(theme, footerActions, width)] : [];
              return [...preview(template, width, height - footer.length), ...compactPicker(footer, width, footer.length)];
            }
            return compactPicker(priorityLines([
              { text: theme.bold(options.title), priority: 1 },
              { text: searchLine(width), priority: 5 },
              { text: template ? row(width, selected) : empty, priority: 4 },
              { text: footerHints(theme, footerActions, width), priority: 3 },
            ], height), width, height);
          }
          const list = (columns: number, rows: number) => [searchLine(columns), ...viewport(theme, options.heading,
            selected, matches.length, selected, matches.length || 1, columns, rows - 1,
            index => template ? row(columns, index) : empty)];
          const detail = (columns: number, rows: number) => !template ? compactPicker([theme.fg("muted", "Try another search.")], columns, rows)
            : previewFocused ? preview(template, columns, rows) : renderDetails(theme, template, columns, rows, options.emptyBody);
          // Every hint keeps its place in both panes; the ones that do nothing here are muted.
          const on = (action: PanelAction, active: boolean) => ({ action, active });
          const hints = groupedHints(theme, [
            [on(previewFocused ? scrollLines : move, previewFocused || matches.length > 1), on(insert, !!template)],
            [on(backToSearch, previewFocused), on(openPreview, !previewFocused && !!template)],
            [on(open, previewFocused), on(copy, previewFocused)],
          ], close, inner);
          return framedPicker(theme, width, options.title, pickerBody(theme, width, inner, bodyHeight, list, detail, 0.3),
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
      TEMPLATE_OVERLAY,
    );

  };

export const installTemplatePicker = (pi: ExtensionAPI, source: PickerOptions["source"], shortcut?: string, copy = copyToClipboard): void => {
  const options: PickerOptions = source === "prompt" ? {
    source, title: "Prompts", heading: "Templates", unreadable: "prompt template", emptyBody: "Empty template",
    emptyCatalogue: "No readable prompt templates. Add templates and run /reload.",
    id: path => basename(path, ".md").replace(/^prompt:/, ""), insertText: template => template.content,
  } : {
    source, title: "Skills", heading: "Skills", unreadable: "skill", emptyBody: "Empty skill",
    emptyCatalogue: "No readable skills. Add skills and run /reload.",
    id: (_path, name) => name, insertText: skill => `/${skill.id} `,
  };
  const description = `Pick a ${source}`;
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
      const templates = await loadTemplates(pi, ctx, active, options);
      if (!active()) return;
      if (templates.length === 0) {
        ctx.ui.notify(options.emptyCatalogue, "info");
        return;
      }
      const choice = await openTemplateOverlay(templates, options)(ctx);
      if (!choice || !active()) return;
      const { action, template } = choice;
      if (action === "insert") {
        ctx.ui.pasteToEditor(options.insertText(template));
      } else if (action === "copy") {
        try {
          await copy(template.content);
        } catch {
          if (active()) ctx.ui.notify(`Could not copy ${options.source} text`, "error");
          return;
        }
        if (active()) ctx.ui.notify(`Copied ${options.source} text`, "info");
      } else {
        const { command, args } = openPromptArgs(template.path);
        const opened = await pi.exec(command, args, { timeout: 5000 }).then(result => result.code === 0, () => false);
        if (!opened && active()) ctx.ui.notify(`Could not open ${oneLine(template.id)} in the default app`, "error");
      }
    } finally {
      if (owner === generation) open = false;
    }
  };

  pi.registerCommand(`${options.source}s`, {
    description,
    handler: async (_args, ctx) => handler(ctx),
  });
  if (shortcut) pi.registerShortcut(shortcut as KeyId, { description, handler });
};
