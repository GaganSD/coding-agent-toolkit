import type { Theme } from "@earendil-works/pi-coding-agent";
import { hyperlink, Input, isKeyRelease, isKeyRepeat, matchesKey, parseColor, visibleWidth, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import { aligned, cycle, focusRow, hint, moveAction, pageTitle, panelAction, selectionKeys, settingsHints, valueRows, type PanelKeys, type ValueEdit, type ValueSetting } from "./panel-focus.ts";
import { bottomAligned, compactPicker, fit, framedPicker, pickerBody, pickerGeometry, pickerRule, sectionRow, viewport } from "./picker-frame.ts";
import { slateThemeChoices, themeTitle, type ThemeStyles } from "./theme-selector.ts";
import { piLogoLines, piMinimalLogoLines } from "./header.ts";
import { progressFrame } from "./working-wave.ts";
import { slateTheme } from "./themes.ts";
import { parseSidebarWidthArg, SIDEBAR_PERCENT_DEFAULT, SLATE_ISSUES_URL, SLATE_REPO_URL } from "./layout.ts";
import type { SessionLabel, SidebarStyle, Surface } from "./surfaces.ts";

/** `part` is what the row changes; the other fields are the saved layout the sketch starts from. */
type Preview = { part: Surface | "spacing" | "details" | "pid" | "perf" | "identity"; on: boolean; sidebarPercent?: number;
  sidebar?: boolean; sidebarStyle?: SidebarStyle; sessionLabel?: SessionLabel; comfortable?: boolean; details?: boolean; pid?: boolean };

export type SettingsRow = {
  section?: string; label: string; detail: string; aliases?: string;
  setting?: ValueSetting; open?: () => void; page?: boolean; preview?: (edit?: ValueEdit) => Preview;
};
type Page = { component: Component; dispose?: () => void };
type Options = {
  styles: ThemeStyles;
  theme: (back: () => void) => Page | undefined;
  bindings: (back: () => void) => Component;
  diagnostics: (columns: number, tone: (glyph: string, active: boolean) => string) => string;
  reportBug: () => void;
  close: () => void;
};
export const SURFACES_SECTION = "Surfaces · requires /reload";

/**
 * A five-row sketch of the Slate window: header, two transcript rows, composer, footer, and the
 * sidebar column on the right. Only the part a setting changes is drawn in accent (dim when off).
 */
function windowPreview(th: Theme, columns: number, { part, on, sidebarPercent, ...saved }: Preview): string[] {
  const inner = columns - 2;
  const showSidebar = part === "sidebar" || part === "perf" ? on : part === "identity" || saved.sidebar !== false;
  const side = showSidebar
    ? Math.max(5, Math.min(inner - 16, Math.round(inner * (sidebarPercent ?? SIDEBAR_PERCENT_DEFAULT) / 100))) : 0;
  const main = inner - (side ? side + 1 : 0);
  const border = (text: string) => th.fg("border", text);
  const lit = (area: Preview["part"]) => part === area && (on || area === "spacing");
  const tone = (area: Preview["part"], text: string) => th.fg(lit(area) ? "accent" : part === area ? "dim" : "muted", text);
  const bar = (size: number) => "━".repeat(Math.max(0, size));
  const cell = (text: string, size: number) => fit(text, size); // fit pads to the full width
  const sidebar = (text: string, area: Preview["part"] = part === "perf" ? "perf" : "sidebar") =>
    side ? tone("sidebar", "│") + tone(area, cell(text, side)) : "";
  const compact = saved.sidebarStyle === "compact";
  // Leave room for the margins and the gap; even the five-column rail fits two one-column bars.
  const perfBar = bar(Math.min(3, Math.floor((side - 3) / 2)));
  const [topRail, bottomRail]: [string, string] = part === "perf" ? [compact ? ` ${perfBar} ${perfBar}` : ` ${perfBar}`, compact ? "" : ` ${perfBar}`]
    : [` ${bar(Math.max(1, side - 3))}`, ` ${bar(Math.max(1, side - 4))}`];
  const identityRail = !on ? "" : saved.sessionLabel === "name" ? topRail : ` ${perfBar} ${perfBar}`;
  const row = (area: Preview["part"], text: string, rail: string, railArea?: Preview["part"]) =>
    border("│") + tone(part === "spacing" ? "spacing" : area, cell(text, main)) + sidebar(rail, railArea) + border("│");
  const comfortable = part === "spacing" ? on : saved.comfortable === true;
  const details = part === "details" ? on : saved.details !== false;
  const pid = part === "pid" ? on : saved.pid === true;
  const meta = [pid ? "pid 4821" : "", details ? "opus · high" : ""].filter(Boolean).join(" · ");
  const metaTone = part === "details" || part === "pid" ? "accent" : "dim";
  const prompt = ` ${part === "editor" && !on ? " " : "›"} ${bar(Math.min(6, main - visibleWidth(meta) - 6))}`;
  const gap = Math.max(1, main - visibleWidth(prompt) - visibleWidth(meta) - 1);
  const editor = (text: string, fg: Parameters<Theme["fg"]>[0]) => th.style(text, { fg, bg: "userMessageBg" });
  const composer = editor(prompt, lit("editor") ? "accent" : part === "editor" ? "dim" : "muted")
    + editor(" ".repeat(gap), "muted") + editor(fit(meta, Math.max(0, main - visibleWidth(prompt) - gap - 1)), metaTone) + editor(" ", "muted");
  const header = border("╭─") + tone("header", " Pi ") + border("─".repeat(Math.max(0, main - 5)) + (side ? "┬" + "─".repeat(side) : "") + "╮");
  const footer = border("╰─") + tone("footer", ` ${bar(3)} · ${bar(5)} `) + border("─".repeat(Math.max(0, main - 14)) + (side ? "┴" + "─".repeat(side) : "") + "╯");
  return [
    header,
    row("transcript", ` ┃ ${bar(Math.min(14, main - 5))}`, part === "identity" ? identityRail : topRail, part === "identity" ? part : undefined),
    row("tool-cards", comfortable ? "" : ` ● ${bar(Math.min(9, main - 5))}`, bottomRail),
    border("│") + composer + sidebar("") + border("│"),
    footer,
  ];
}

export class SettingsPanel implements Component {
  private search = new Input({ prompt: "" });
  private selected = 0;
  private focusedPanel = false;
  private closed = false;
  private edit?: ValueEdit;
  private page?: Page;
  private controls: ReturnType<typeof selectionKeys>;
  private themeRow: SettingsRow;
  private rows: SettingsRow[];
  private matches: SettingsRow[];
  private tui: Pick<TUI, "terminal" | "requestRender">;
  private theme: () => Theme;
  private options: Options;

  constructor(rows: SettingsRow[], tui: SettingsPanel["tui"], theme: () => Theme, keys: PanelKeys, options: Options) {
    this.tui = tui; this.theme = theme; this.options = options;
    this.controls = selectionKeys(keys);
    const back = () => { this.page = undefined; this.focused = this.focusedPanel; };
    this.themeRow = { label: "Theme", detail: "Theme, palette, logo and animation.", aliases: "effort-border effort border progress working animation",
      page: true, open: () => { this.page = options.theme(back); } };
    this.rows = this.matches = [
      this.themeRow,
      { label: "Shortcuts", detail: "Assign keys to Slate actions.", page: true, open: () => { this.page = { component: options.bindings(back) }; } },
      ...rows,
      { section: "Help", label: "Diagnostics", detail: "Show active features, fallbacks and next steps.", page: true,
        open: () => { this.page = { component: this.diagnostics(back) }; } },
      { section: "Help", label: "Report a bug", detail: `Something not working or feature request? Open an issue on GitHub!\n${hyperlink("Repo", SLATE_REPO_URL)} · ${hyperlink("Issues", SLATE_ISSUES_URL)}`, open: options.reportBug },
    ];
  }

  get focused(): boolean { return this.focusedPanel; }
  set focused(value: boolean) {
    this.focusedPanel = value;
    this.search.focused = value && !this.edit && !this.page;
    if (this.edit?.input) this.edit.input.focused = value;
  }
  invalidate(): void { this.search.invalidate(); this.edit?.input?.invalidate(); this.page?.component.invalidate(); }
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.edit?.restore(); this.edit = undefined;
      this.page?.dispose?.(); this.page = undefined;
    } finally { this.options.close(); }
  }

  private actions() {
    // Space belongs to the search box, so it never confirms or opens here.
    const typed = (data: string) => matchesKey(data, "space");
    const row = this.matches[this.selected];
    const edit = this.edit;
    const move = { ...moveAction(this.controls, 0, step => {
      if (edit) edit.move(step);
      else this.selected = cycle(this.selected, step, this.matches.length);
    }, true), label: edit ? "Choose" : "Move" };
    const activate = () => {
      if (row?.open) row.open();
      else this.edit = row?.setting?.edit();
    };
    const confirm = panelAction(this.controls.confirm, edit ? "Save" : row?.open ? "Open" : "Change", 1,
      data => this.controls.confirms(data) && !typed(data), () => {
        if (!edit) activate();
        else if (edit.save()) this.edit = undefined;
      });
    const back = panelAction(this.controls.backLabel, "Back", 2, this.controls.back,
      () => { edit?.restore(); this.edit = undefined; });
    const open = panelAction(this.controls.openLabel, row?.open ? "Open" : "Edit", 3, data => this.controls.open(data) && !typed(data), activate);
    const close = panelAction(this.controls.cancel, "Close", 4, this.controls.matchesCancel,
      () => { if (edit) back.run(""); else this.dispose(); });
    return { move: hint(move, edit ? true : this.matches.length > 1), confirm: hint(confirm, !!row),
      back: hint(back, !!edit), open: hint(open, !edit && !!(row?.page || row?.setting)), close };
  }

  handleInput(data: string): void {
    if (this.closed || isKeyRelease(data)) return;
    if (this.page) this.page.component.handleInput?.(data);
    else {
      if (matchesKey(data, "ctrl+c")) { this.dispose(); return; }
      const { move, confirm, back, open, close } = this.actions();
      const action = [hint(close), move, confirm, back, open].find(({ action, active }) => active && action.matches(data))?.action;
      if (action) {
        if (!isKeyRepeat(data) || action.repeatable) action.run(data);
      } else if (this.edit?.input) this.edit.input.handleInput(data);
      else if (!this.edit) {
        const before = this.search.getValue();
        this.search.handleInput(data);
        const query = this.search.getValue().trim().toLowerCase();
        if (before !== this.search.getValue()) {
          this.matches = this.rows.filter(row => [row.label, row.detail, row.aliases].some(text => text?.toLowerCase().includes(query)));
          this.selected = 0;
        }
      }
    }
    this.focused = this.focusedPanel;
    if (!this.closed) this.tui.requestRender();
  }

  private searchLine(th: Theme, columns: number): string {
    const label = columns >= 9 ? "Search  " : "";
    const size = columns - label.length;
    const text = this.edit ? this.search.getValue() : this.search.render(size)[0] ?? "";
    return th.fg(this.edit ? "muted" : "accent", label) + th.style(fit(text, size), { bg: "userMessageBg" });
  }

  private details(th: Theme, row: SettingsRow | undefined, columns: number, rows: number): string[] {
    if (!row) return compactPicker(["Try another search."], columns, rows);
    const title = th.style(row.label, { fg: "accent", bold: true });
    const lines = row === this.themeRow ? [title, ""] : [title, ...wrapTextWithAnsi(row.detail, columns), ""];
    const section = (label: string) => sectionRow(th, label);
    const setting = row.setting;
    if (setting) {
      const edit = this.edit;
      const values = valueRows(th, setting, columns, edit);
      const error = edit?.input && edit.error ? th.fg("error", `  ${edit.error}`) : undefined;
      if (edit?.input) {
        const prefix = columns >= 16 ? "› Custom  [ " : "› [";
        const value = edit.input.getValue();
        const suffix = ` ]${value.endsWith(edit.unit) ? "" : edit.unit}`;
        const size = Math.max(0, Math.min(10, Math.max(3, visibleWidth(value) + 1), columns - prefix.length - suffix.length));
        values[edit.index] = th.style(prefix + (edit.input.render(size)[0] ?? "") + suffix, { bg: "selectedBg" });
        if (error) values.splice(edit.index + 1, 0, error);
      }
      if (rows < lines.length + values.length) {
        const caption = rows > (error ? 2 : 1) ? [title] : [];
        const slots = rows - caption.length;
        const active = edit?.index ?? setting.current();
        const start = Math.max(0, active - slots + 1 + Number(!!error && slots > 1));
        return compactPicker([...caption, ...values.slice(start)], columns, rows);
      }
      lines.push(...values);
      const preview = row.preview?.(edit);
      if (preview && columns >= 24) {
        if (preview.sidebarPercent !== undefined && edit?.input) {
          const parsed = parseSidebarWidthArg(edit.input.getValue());
          if (parsed.ok) preview.sidebarPercent = parsed.percent ?? SIDEBAR_PERCENT_DEFAULT;
        }
        const sketch = windowPreview(th, columns, preview);
        // Shed the heading before the sketch when the option list is long.
        return bottomAligned(lines, rows - lines.length > sketch.length + 1 ? [section("Preview"), ...sketch] : sketch, columns, rows);
      }
    } else if (row === this.themeRow) {
      // Show the look instead of listing settings: palette strip, then the header mark and animation as saved.
      const name = slateTheme(th.name)?.name ?? th.name;
      const choice = slateThemeChoices(name).find(choice => choice.variants.some(variant => variant.name === name));
      const palette = choice?.variants.find(variant => variant.name === name);
      const colors = choice?.variants.flatMap(({ color }) => color ? [color] : []) ?? [];
      const cells = colors.length ? Math.max(1, Math.floor(columns / colors.length)) : 0;
      const strip = colors.map(color => th.style("█".repeat(cells), { fg: parseColor(color) })).join("") || th.fg("muted", "▒".repeat(Math.min(columns, 16)));
      const { logo, progress } = this.options.styles;
      const [top, bottom] = logo?.selection() === "original" ? piLogoLines(th) : piMinimalLogoLines(th);
      const frame = progressFrame(3, Math.max(4, columns - 16), progress?.selection() ?? "waves");
      lines.push(strip, `${choice ? themeTitle(choice) : name ?? "System default"}${palette ? ` · ${th.fg("accent", palette.label)}` : ""}`, "",
        `${top}  ${th.fg("text", "Pi Agent")}`, `${bottom}  ${th.fg("accent", frame)} ${th.fg("muted", "Working…")}`);
      return bottomAligned(lines, [th.fg("dim", "alias: /theme")], columns, rows);
    } else if (row.label === "Shortcuts") {
      return bottomAligned(lines, [th.fg("dim", "alias: /shortcuts")], columns, rows);
    }
    return compactPicker(lines, columns, rows);
  }

  render(width: number): readonly string[] {
    if (this.page) return this.page.component.render(width);
    const th = this.theme();
    const { height, tiny, inner, bodyHeight } = pickerGeometry(width, this.tui.terminal.rows);
    const row = this.matches[this.selected];
    const { move, confirm, back, open, close } = this.actions();
    const title = "Slate settings";
    if (tiny) return compactPicker(this.edit ? this.details(th, row, width, height) :
      [this.searchLine(th, width), row ? `${row.label}${row.setting ? ` · ${row.setting.value()}` : ""}` : "No matching settings", title], width, height);
    const list = (columns: number, rows: number) => {
      const entries: (string | number)[] = [];
      this.matches.forEach((item, index) => {
        if (item.section && item.section !== this.matches[index - 1]?.section) {
          if (index && !this.matches[index - 1]?.section) entries.push("rule");
          entries.push(item.section);
        }
        entries.push(index);
      });
      return viewport(th, "", this.selected, this.matches.length, entries.indexOf(this.selected), entries.length || 1, columns, rows, index => {
        const entry = entries[index];
        if (entry === "rule") return pickerRule(th, columns);
        if (entry === SURFACES_SECTION) return `${sectionRow(th, "Surfaces")} ${th.fg("dim", "· requires /reload")}`;
        if (typeof entry === "string") return sectionRow(th, entry);
        if (entry === undefined) return th.fg("muted", "No matching settings");
        const item = this.matches[entry]!;
        const label = item.page ? th.bold(item.label) : item.label;
        const value = item.page ? th.style("›", { fg: "accent", bold: true }) : item.setting ? "" : th.fg("muted", "↗");
        return focusRow(th, aligned(label, value, columns - 2, 1, visibleWidth(value)), entry === this.selected, !this.edit, columns);
      }, true);
    };
    const body = pickerBody(th, width, inner, bodyHeight - 1, list, (columns, rows) => this.details(th, row, columns, rows), 0.4);
    return framedPicker(th, width, title, [this.searchLine(th, inner), ...body], ["", settingsHints(th, inner, move, confirm, back, open, close), ""]);
  }

  private diagnostics(back: () => void): Component {
    let scroll = 0, max = 0;
    const move = { ...moveAction(this.controls, 0, step => { scroll = Math.max(0, Math.min(max, scroll + step)); }, true), label: "Scroll" };
    const previous = panelAction(this.controls.backLabel, "Settings", 2, this.controls.back, back);
    const close = panelAction(this.controls.cancel, "Back", 4, this.controls.matchesCancel, back);
    const inactive = (key: string, label: string) => hint(panelAction(key, label, 0, () => false, () => {}), false);
    return {
      invalidate() {},
      handleInput: data => {
        if (isKeyRelease(data)) return;
        if (matchesKey(data, "ctrl+c")) { back(); return; }
        const action = [previous, move].find(action => action.matches(data));
        if (action && (!isKeyRepeat(data) || action.repeatable)) action.run(data);
      },
      render: width => {
        const th = this.theme();
        const { height, tiny, inner, bodyHeight } = pickerGeometry(width, this.tui.terminal.rows);
        const lines = this.options.diagnostics(tiny ? width : inner, (glyph, active) => th.fg(active ? "accent" : "muted", glyph)).split("\n");
        const rows = tiny ? height : bodyHeight;
        max = Math.max(0, lines.length - rows);
        scroll = Math.min(scroll, max);
        const body = compactPicker(lines.slice(scroll), tiny ? width : inner, rows);
        if (tiny) return body;
        return framedPicker(th, width, pageTitle(th, "Diagnostics", true), body, ["", settingsHints(th, inner,
          hint(move, max > 0), inactive(this.controls.confirm, "Open"), hint(previous), inactive(this.controls.openLabel, "Open"), close), ""]);
      },
    };
  }
}
