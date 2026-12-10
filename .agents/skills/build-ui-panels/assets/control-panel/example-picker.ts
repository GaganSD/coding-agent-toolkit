// Starting point for a list + preview picker, modelled on pi-slate's /prompts and /skills.
// Copy it, rename `ExamplePicker`, and change the item fields and item actions (o, c).
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Input, isKeyRelease, isKeyRepeat, matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import { compactPicker, framedPicker, pickerBody, pickerGeometry, sectionRow, viewport } from "./frame.ts";
import { aligned, cycle, focusRow, groupedHints, moveAction, panelAction, selectionKeys, type PanelKeys } from "./panel.ts";

export type Item = { id: string; label: string; description: string; body: string };
export type Choice = { action: "use" | "open" | "copy"; item: Item };

export class ExamplePicker implements Component {
  private search = new Input({ prompt: "" });
  private matches: Item[];
  private selected = 0;
  private preview = false; // true when the right pane has focus
  private scroll = 0;
  private maxScroll = 0;
  private closed = false;
  private focusedPanel = false;
  private controls: ReturnType<typeof selectionKeys>;
  private items: Item[];
  private tui: Pick<TUI, "terminal" | "requestRender">;
  private theme: () => Theme;
  private done: (choice?: Choice) => void;

  constructor(items: Item[], tui: ExamplePicker["tui"], theme: () => Theme, keys: PanelKeys, done: (choice?: Choice) => void) {
    this.items = this.matches = items; this.tui = tui; this.theme = theme; this.done = done;
    this.controls = selectionKeys(keys);
  }

  get focused(): boolean { return this.focusedPanel; }
  set focused(value: boolean) { this.focusedPanel = value; this.search.focused = value && !this.preview; }
  invalidate(): void { this.search.invalidate(); }
  dispose(): void { this.finish(); }

  private finish(choice?: Choice): void {
    if (this.closed) return;
    this.closed = true;
    this.done(choice);
  }

  private actions() {
    const c = this.controls;
    const item = this.matches[this.selected];
    const pick = (action: Choice["action"]) => () => { if (item) this.finish({ action, item }); };
    const setPreview = (on: boolean) => () => { this.preview = on; this.scroll = 0; this.focused = this.focusedPanel; };
    return {
      // Move and Scroll share one slot; the label changes, the column does not.
      move: moveAction(c, 0, step => {
        if (this.preview) this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + step));
        else if (this.matches.length) this.selected = cycle(this.selected, step, this.matches.length);
      }, "Scroll"),
      use: panelAction(c.confirm, "Use", 1, c.confirms, pick("use")),
      back: panelAction(c.backLabel, "Back", 2, c.back, setPreview(false)),
      forward: panelAction(c.openLabel, "Preview", 3, c.open, setPreview(true)),
      // Letters belong to the search field, so they work only while the preview has focus.
      open: panelAction("o", "Open", 4, data => matchesKey(data, "o"), pick("open")),
      copy: panelAction("c", "Copy", 5, data => matchesKey(data, "c"), pick("copy")),
      close: panelAction(c.cancel, "Close", 6, c.matchesCancel, () => this.finish()),
    };
  }

  handleInput(data: string): void {
    if (this.closed || isKeyRelease(data)) return;
    if (matchesKey(data, "ctrl+c")) { this.finish(); return; }
    const a = this.actions();
    const item = this.matches[this.selected];
    // Close and movement first, so a remapped cancel key can never run the main action.
    const live = this.preview ? [a.close, a.move, a.use, a.open, a.copy, a.back]
      : [a.close, a.move, ...(item ? [a.forward, a.use] : [])];
    const action = live.find(candidate => candidate.matches(data));
    if (action) { if (!isKeyRepeat(data) || action.repeatable) action.run(data); }
    else if (!this.preview) {
      const before = this.search.getValue();
      this.search.handleInput(data);
      const query = this.search.getValue().trim().toLowerCase();
      if (query !== before.trim().toLowerCase()) {
        this.matches = this.items.filter(i => [i.id, i.label, i.description].some(text => text.toLowerCase().includes(query)));
        this.selected = 0;
      }
    }
    if (!this.closed) this.tui.requestRender();
  }

  /** Right pane at rest: accent name, dim id, description, then `── Preview` and the body. */
  private details(th: Theme, item: Item, columns: number, rows: number): string[] {
    const body = wrapTextWithAnsi(item.body, columns);
    if (this.preview) {
      // Preview focus: the header carries a muted position; the body scrolls.
      const page = Math.max(1, rows - 2);
      this.maxScroll = Math.max(0, body.length - page);
      this.scroll = Math.min(this.scroll, this.maxScroll);
      const range = `${this.scroll + 1}–${Math.min(this.scroll + page, body.length)} / ${body.length}${this.scroll + page < body.length ? " ↓" : ""}`;
      const header = aligned(th.style(item.label, { fg: "accent", bold: true }), th.fg("muted", range), columns, 2, visibleWidth(range));
      return compactPicker([header, "", ...body.slice(this.scroll, this.scroll + page)], columns, rows);
    }
    return compactPicker([th.style(item.label, { fg: "accent", bold: true }), th.fg("dim", item.id),
      ...wrapTextWithAnsi(item.description, columns), "", sectionRow(th, "Preview"), ...body], columns, rows);
  }

  render(width: number): readonly string[] {
    const th = this.theme();
    const { height, tiny, inner, bodyHeight } = pickerGeometry(width, this.tui.terminal.rows);
    const item = this.matches[this.selected];
    const searchLine = (columns: number) => {
      const label = columns >= 9 ? "Search  " : "";
      const size = columns - label.length;
      const text = this.preview ? this.search.getValue() : this.search.render(size)[0] ?? "";
      return th.fg(this.preview ? "muted" : "accent", label) + th.style(compactPicker([text], size, 1)[0]!, { bg: "userMessageBg" });
    };
    if (tiny) return compactPicker([searchLine(width), item?.label ?? "No matches", th.bold("Example")], width, height);
    // Search sits at the top of the list pane here; settings panels put it across both panes.
    const list = (columns: number, rows: number) => [searchLine(columns), ...viewport(th, "Items", this.selected, this.matches.length,
      this.selected, this.matches.length || 1, columns, rows - 1, index => item
        ? focusRow(th, this.matches[index]!.label, index === this.selected, !this.preview, columns) : th.fg("muted", "No matches"))];
    const detail = (columns: number, rows: number) => item ? this.details(th, item, columns, rows)
      : compactPicker([th.fg("muted", "Try another search.")], columns, rows);
    const a = this.actions();
    const on = (action: typeof a.move, active: boolean) => ({ action, active });
    // Three fixed groups; inactive hints dim in place. Esc Close is pinned right.
    const hints = groupedHints(th, [
      [on(a.move, this.preview || this.matches.length > 1), on(a.use, !!item)],
      [on(a.back, this.preview), on(a.forward, !this.preview && !!item)],
      [on(a.open, this.preview), on(a.copy, this.preview)],
    ], a.close, inner);
    return framedPicker(th, width, "Example", pickerBody(th, width, inner, bodyHeight, list, detail, 0.3), ["", hints, ""]);
  }
}
