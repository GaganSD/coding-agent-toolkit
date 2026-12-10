// Starting point for a settings panel, modelled on pi-slate's SettingsPanel. Copy it, rename `Example`,
// replace the rows, and keep the layout, footer and key handling as they are.
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, isKeyRelease, isKeyRepeat, matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import { bottomAligned, compactPicker, fit, framedPicker, pickerBody, pickerGeometry, pickerRule, PICKER_OVERLAY, sectionRow, viewport } from "./frame.ts";
import { aligned, cycle, focusRow, hint, moveAction, panelAction, selectionKeys, settingsHints, valueRows, type PanelKeys, type ValueEdit, type ValueSetting } from "./panel.ts";

export type Row = {
  /** Rows sharing a section sit under one `── Section` heading. Leave it off for page rows at the top. */
  section?: string;
  label: string;
  /** One plain sentence. It is shown under the title in the right pane and matched by search. */
  detail: string;
  /** Extra search words, never shown. */
  aliases?: string;
  /** A setting edited in the right pane. */
  setting?: ValueSetting;
  /** A page (bold label, accent ›) or an action (muted ↗). */
  open?: () => void;
  page?: boolean;
  /** Bottom-aligned sketch of what the setting changes; `edit` is set while choosing. */
  preview?: (th: Theme, columns: number, edit?: ValueEdit) => string[];
  /** Pinned to the bottom of the right pane, e.g. `alias: /example-keys`. */
  footnote?: string;
};
export type Page = { component: Component; dispose?: () => void };

export class ExamplePanel implements Component {
  private search = new Input({ prompt: "" });
  private selected = 0;
  private focusedPanel = false;
  private closed = false;
  private edit?: ValueEdit;
  private page?: Page;
  private matches: Row[];
  private controls: ReturnType<typeof selectionKeys>;
  private title: string;
  private rows: Row[];
  private tui: Pick<TUI, "terminal" | "requestRender">;
  private theme: () => Theme;
  private close: () => void;

  // Plain fields, not parameter properties: Pi loads extensions with type stripping only.
  constructor(title: string, rows: Row[], tui: ExamplePanel["tui"], theme: () => Theme, keys: PanelKeys, close: () => void) {
    this.title = title; this.rows = this.matches = rows; this.tui = tui; this.theme = theme; this.close = close;
    this.controls = selectionKeys(keys);
  }

  /** Open a sub-page in place of the list; its Esc should call `back`. */
  openPage(make: (back: () => void) => Page): void {
    this.page = make(() => { this.page?.dispose?.(); this.page = undefined; this.focused = this.focusedPanel; this.tui.requestRender(); });
  }

  get focused(): boolean { return this.focusedPanel; }
  set focused(value: boolean) {
    this.focusedPanel = value;
    this.search.focused = value && !this.edit && !this.page;
    if (this.edit?.input) this.edit.input.focused = value;
  }
  invalidate(): void { this.search.invalidate(); this.edit?.input?.invalidate(); this.page?.component.invalidate(); }

  /** Idempotent: restores any unsaved preview and always settles the caller, however the overlay closes. */
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.edit?.restore(); this.edit = undefined; this.page?.dispose?.(); this.page = undefined; }
    finally { this.close(); }
  }

  /** One list of actions drives both input handling and the footer, so hints never lie. */
  private actions() {
    const row = this.matches[this.selected];
    const edit = this.edit;
    const typed = (data: string) => matchesKey(data, "space"); // Space belongs to the search box.
    const move = moveAction(this.controls, 0, step => {
      if (edit) edit.move(step); else if (this.matches.length) this.selected = cycle(this.selected, step, this.matches.length);
    }, edit ? "Choose" : "Move");
    const activate = () => { if (row?.open) row.open(); else this.edit = row?.setting?.edit(); };
    const confirm = panelAction(this.controls.confirm, edit ? "Save" : row?.open ? "Open" : "Change", 1,
      data => this.controls.confirms(data) && !typed(data), () => { if (!edit) activate(); else if (edit.save()) this.edit = undefined; });
    const back = panelAction(this.controls.backLabel, "Back", 2, this.controls.back, () => { edit?.restore(); this.edit = undefined; });
    const open = panelAction(this.controls.openLabel, row?.open ? "Open" : "Edit", 3, data => this.controls.open(data) && !typed(data), activate);
    const close = panelAction(this.controls.cancel, "Close", 4, this.controls.matchesCancel, () => { if (edit) back.run(""); else this.dispose(); });
    return {
      move: hint(move, edit ? true : this.matches.length > 1), confirm: hint(confirm, !!row),
      back: hint(back, !!edit), open: hint(open, !edit && !!(row?.page || row?.setting)), close,
    };
  }

  handleInput(data: string): void {
    if (this.closed || isKeyRelease(data)) return;
    if (this.page) this.page.component.handleInput?.(data);
    else {
      if (matchesKey(data, "ctrl+c")) { this.dispose(); return; }
      const { move, confirm, back, open, close } = this.actions();
      // Close first, then movement: a remapped cancel or nav key must never save or open.
      const action = [hint(close), move, confirm, back, open].find(({ action, active }) => active && action.matches(data))?.action;
      if (action) { if (!isKeyRepeat(data) || action.repeatable) action.run(data); }
      else if (this.edit?.input) this.edit.input.handleInput(data);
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

  /** Right pane: accent title, one-line detail, options, then a bottom-aligned preview or footnote. */
  private details(th: Theme, row: Row | undefined, columns: number, rows: number): string[] {
    if (!row) return compactPicker(["Try another search."], columns, rows);
    const lines = [th.style(row.label, { fg: "accent", bold: true }), ...wrapTextWithAnsi(row.detail, columns), ""];
    if (row.setting) {
      const values = valueRows(th, row.setting, columns, this.edit);
      const edit = this.edit;
      if (edit?.input) {
        const value = edit.input.getValue();
        const prefix = "› Custom  [ ", suffix = ` ]${value.endsWith(edit.unit) ? "" : edit.unit}`;
        const size = Math.max(3, Math.min(10, visibleWidth(value) + 1));
        values[edit.index] = th.style(prefix + (edit.input.render(size)[0] ?? "") + suffix, { bg: "selectedBg" });
        if (edit.error) values.splice(edit.index + 1, 0, th.fg("error", `  ${edit.error}`));
      }
      lines.push(...values);
      const sketch = row.preview?.(th, columns, edit);
      // Bottom-aligned so the sketch stays on the same rows however many options a setting has.
      if (sketch) return bottomAligned(lines, rows - lines.length > sketch.length + 1 ? [sectionRow(th, "Preview"), ...sketch] : sketch, columns, rows);
    }
    if (row.footnote) return bottomAligned(lines, [th.fg("dim", row.footnote)], columns, rows);
    return compactPicker(lines, columns, rows);
  }

  render(width: number): readonly string[] {
    if (this.page) return this.page.component.render(width);
    const th = this.theme();
    const { height, tiny, inner, bodyHeight } = pickerGeometry(width, this.tui.terminal.rows);
    const row = this.matches[this.selected];
    if (tiny) return compactPicker(this.edit ? this.details(th, row, width, height)
      : [this.searchLine(th, width), row?.label ?? "No matching settings", this.title], width, height);
    const list = (columns: number, rows: number) => {
      // Page rows first, a full-width rule, then `── Section` groups. Labels only: no values on the left.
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
        if (typeof entry === "string") return sectionRow(th, entry);
        if (entry === undefined) return th.fg("muted", "No matching settings");
        const item = this.matches[entry]!;
        const label = item.page ? th.bold(item.label) : item.label;
        const mark = item.page ? th.style("›", { fg: "accent", bold: true }) : item.setting ? "" : th.fg("muted", "↗");
        return focusRow(th, aligned(label, mark, columns - 2, 1, visibleWidth(mark)), entry === this.selected, !this.edit, columns);
      }, true);
    };
    const { move, confirm, back, open, close } = this.actions();
    const body = pickerBody(th, width, inner, bodyHeight - 1, list, (columns, rows) => this.details(th, row, columns, rows), 0.4);
    return framedPicker(th, width, this.title, [this.searchLine(th, inner), ...body], ["", settingsHints(th, inner, move, confirm, back, open, close), ""]);
  }
}

/** Register `/example` and open the panel as a centred overlay. Resolves once, however it closes. */
export function registerExamplePanel(pi: ExtensionAPI, rows: (ctx: ExtensionContext) => Row[]): void {
  pi.registerCommand("example", {
    description: "Example settings",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      await ctx.ui.custom<void>((tui, theme, keys, done) =>
        new ExamplePanel("Example settings", rows(ctx), tui, () => theme, keys, () => done()), PICKER_OVERLAY);
    },
  });
}
