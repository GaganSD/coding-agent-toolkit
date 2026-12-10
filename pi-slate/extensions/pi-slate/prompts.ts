import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { parseFrontmatter, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Input, isKeyRelease, isKeyRepeat, matchesKey, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { cycle, focusRow, footerHints, moveAction, panelAction, priorityLines, selectionKeys } from "./panel-focus.ts";
import { compactPicker, framedPicker, pickerBody, pickerGeometry, PICKER_OVERLAY, viewport } from "./picker-frame.ts";
import { shortcutLabel } from "./shortcuts.ts";

type Prompt = {
  id: string;
  name?: string;
  description?: string;
  content: string;
};

const pickString = (value: unknown): string | undefined => {
  const text = typeof value === "string" ? value.trim() : undefined;
  return text || undefined;
};

const parsePrompt = (id: string, source: string): Prompt => {
  const { frontmatter, body } = parseFrontmatter(source);

  return {
    id,
    name: pickString(frontmatter.name)?.replace(/[\r\n]+/g, " "),
    description: pickString(frontmatter.description),
    content: body,
  };
};

const loadPrompt =
  (read: typeof readFile) =>
  async (path: string): Promise<Prompt> => {
    const id = basename(path, ".md").replace(/^prompt:/, "");
    const source = await read(path, "utf8");

    return parsePrompt(id, source);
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

function renderDetails(th: Theme, prompt: Prompt, columns: number, rows: number): string[] {
  const lines = [th.style(promptLabel(prompt), { fg: "accent", bold: true })];
  if (prompt.name) lines.push(th.fg("dim", oneLine(prompt.id)));
  const description = oneLine(prompt.description?.slice(0, 500) ?? "");
  const descriptionLines = description ? wrapTextWithAnsi(description, columns) : [];
  const maxDescription = Math.max(0, Math.min(3, rows - lines.length - 3));
  lines.push(...descriptionLines.slice(0, maxDescription).map((line, i) => th.fg("text",
    i === maxDescription - 1 && i + 1 < descriptionLines.length ? `${line}…` : line)));
  if (rows - lines.length >= 3) lines.push("");
  if (rows - lines.length >= 2) lines.push(th.fg("muted", "Preview"));

  const slots = rows - lines.length;
  if (slots > 0) {
    // Bound the work per render even when the template is very large.
    const limit = columns * (slots + 1) * 4;
    const snippet = displayText(prompt.content.slice(0, limit));
    const preview = snippet.trim() ? wrapTextWithAnsi(snippet, columns) : ["Empty template"];
    const clipped = preview.length > slots || prompt.content.length > limit;
    lines.push(...preview.slice(0, clipped && slots > 1 ? slots - 1 : slots).map(line => th.fg("text", line)));
    if (clipped && slots > 1) lines.push(th.fg("dim", "…"));
  }
  return compactPicker(lines, columns, rows);
}

const openPromptsOverlay =
  (prompts: Prompt[]) =>
  async (ctx: ExtensionContext, active: () => boolean): Promise<void> => {
    const selected = await ctx.ui.custom<string | undefined>(
      (tui, theme, keybindings, done) => {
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
        let page = 1;
        let maxScroll = 0;
        let wrapped: { prompt: Prompt; columns: number; lines: string[] } | undefined;
        const focusPreview = (value: boolean) => {
          previewFocused = value;
          search.focused = focused && !value;
          if (value) scroll = 0;
        };
        const scrollBy = (step: number) => { scroll = Math.max(0, Math.min(maxScroll, scroll + step)); };
        const finish = (value?: string) => { closed = true; done(value); };
        const close = panelAction(controls.cancel, "Close", 4, controls.matchesCancel, () => finish());
        const move = moveAction(controls, 0, step => { if (matches.length) selected = cycle(selected, step, matches.length); }, true);
        const openPreview = panelAction("→", "Preview", 1, data => matchesKey(data, "right"), () => focusPreview(true));
        const backToSearch = panelAction("←", "Search", 1, data => matchesKey(data, "left"), () => focusPreview(false));
        const scrollLines = { ...moveAction(controls, 0, scrollBy, true), label: "Scroll" };
        const scrollPages = { ...panelAction("PgUp/PgDn", "Page", 3,
          data => matchesKey(data, "pageUp") || matchesKey(data, "pageDown"),
          data => scrollBy(matchesKey(data, "pageUp") ? -page : page), true), optional: true };
        // Unlike settings pickers, Space belongs to the search box by default.
        const insert = panelAction(confirm, "Insert", 2, data => keybindings.matches(data, "tui.select.confirm"), () => {
          const prompt = matches[selected];
          if (prompt) finish(prompt.content);
        });

        const actions = () => previewFocused ? [close, backToSearch, scrollLines, scrollPages, insert]
          : [close, move, ...(matches[selected] ? [openPreview, insert] : [])];
        const preview = (prompt: Prompt, columns: number, rows: number, heading: boolean) => {
          if (!wrapped || wrapped.prompt !== prompt || wrapped.columns !== columns) {
            const body = displayText(prompt.content);
            wrapped = { prompt, columns, lines: body.trim() ? wrapTextWithAnsi(body, Math.max(1, columns)) : ["Empty template"] };
          }
          const { lines } = wrapped;
          page = Math.max(1, rows - Number(heading));
          maxScroll = Math.max(0, lines.length - page);
          scrollBy(0);
          const title = `Preview ${scroll + 1}–${Math.min(scroll + page, lines.length)}/${lines.length}`;
          const body = lines.slice(scroll, scroll + page).map(line => theme.fg("text", line));
          return compactPicker(heading ? [theme.style(title, { fg: "accent", bold: true }), ...body] : body, columns, rows);
        };

        const render = (width: number) => {
          const { height, tiny, inner, bodyHeight } = pickerGeometry(width, tui.terminal.rows);
          const prompt = matches[selected];
          const hints = actions().filter(action => action !== move || matches.length > 1);
          const searchLine = (columns: number) => {
            const label = columns >= 9 ? "Search: " : "";
            return theme.fg(previewFocused ? "muted" : "accent", label) + search.render(columns - label.length)[0];
          };
          const row = (columns: number, index: number) => focusRow(theme, promptLabel(matches[index]!), index === selected, !previewFocused, columns);
          const empty = theme.fg("muted", "No matching prompts");
          if (tiny) {
            if (previewFocused && prompt) {
              const footer = height >= 3 ? [footerHints(theme, hints, width)] : [];
              return [...preview(prompt, width, height - footer.length, height >= 2), ...compactPicker(footer, width, footer.length)];
            }
            return compactPicker(priorityLines([
              { text: theme.bold("Prompts"), priority: 1 },
              { text: searchLine(width), priority: 5 },
              { text: prompt ? row(width, selected) : empty, priority: 4 },
              { text: footerHints(theme, hints, width), priority: 3 },
            ], height), width, height);
          }
          const list = (columns: number, rows: number) => [searchLine(columns), ...viewport(theme, "Templates",
            selected, matches.length, selected, matches.length || 1, columns, rows - 1,
            index => prompt ? row(columns, index) : empty)];
          const detail = (columns: number, rows: number) => !prompt ? compactPicker([theme.fg("muted", "Try another search.")], columns, rows)
            : previewFocused ? preview(prompt, columns, rows, true) : renderDetails(theme, prompt, columns, rows);
          return framedPicker(theme, width, "Prompts", pickerBody(theme, width, inner, bodyHeight, list, detail),
            ["", footerHints(theme, hints, inner), ""], previewFocused ? "borderAccent" : "border");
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
      PICKER_OVERLAY,
    );

    if (active() && selected !== undefined) {
      ctx.ui.pasteToEditor(selected);
    }
  };

export const installPromptPicker = (pi: ExtensionAPI, shortcut?: string): void => {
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
      await openPromptsOverlay(prompts)(ctx, active);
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
