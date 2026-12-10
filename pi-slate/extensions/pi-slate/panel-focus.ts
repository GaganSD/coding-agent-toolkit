import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, visibleWidth, type KeybindingsManager } from "@earendil-works/pi-tui";
import { fit, pickerRule, sectionRow, viewport } from "./picker-frame.ts";
import { canonicalKey, keyTaken, sameKeyName, shortcutLabel } from "./shortcuts.ts";

/** Right-align one cell inside a fixed column. */
export function rightAlign(text: string, columns: number): string {
  const clipped = visibleWidth(text) > columns ? fit(text, columns) : text;
  return " ".repeat(Math.max(0, columns - visibleWidth(clipped))) + clipped;
}

/** Join a flexible left cell and a fixed right cell. The right cell keeps its width when space is short. */
export function aligned(left: string, right: string, columns: number, gap: number, rightWidth: number): string {
  const width = Math.max(0, columns);
  const rightCol = Math.min(rightWidth, Math.max(0, width - gap));
  const gapWidth = rightCol ? gap : 0;
  const leftCol = Math.max(0, width - rightCol - gapWidth);
  return fit(left, leftCol) + " ".repeat(gapWidth) + fit(right, rightCol);
}


/** A list row whose cursor stays visible in both panes: text when focused, muted when not. */
export function focusRow(th: Theme, text: string, selected: boolean, focused: boolean, columns: number): string {
  const bodyWidth = Math.max(0, columns - 2);
  if (!selected) return `  ${fit(text, bodyWidth)}`;
  let body = fit(text, bodyWidth);
  // Clipping styled text inserts a full reset, which would punch through selectedBg.
  // Plain text keeps one background wrap across the whole row.
  if (body.includes("\x1b[0m") || body.includes("\x1b[49m")) body = fit(stripVTControlCharacters(text), bodyWidth);
  const marker = th.fg(focused ? "text" : "muted", "›");
  const painted = th.style(body, { fg: "text", bold: focused });
  return th.style(`${marker} ${painted}`, { bg: "selectedBg" });
}

/** Viewport over sectioned rows. Trailing items beyond countedItems don't show a position. */
export function sectionedViewport<T extends { section?: string }>(th: Theme, title: string, items: readonly T[],
  selectedIndex: number, columns: number, rowCount: number,
  render: (item: T, index: number) => string, countedItems = items.length, ruleBefore?: string): string[] {
  const rows: (string | number | null)[] = [];
  let current: string | undefined;
  items.forEach((item, index) => {
    const next = item.section;
    if (next && next !== current) {
      if (next === ruleBefore) rows.push(null);
      rows.push(next);
    }
    current = next;
    rows.push(index);
  });
  const selectedRowIndex = Math.max(0, rows.indexOf(selectedIndex));
  const position = selectedIndex < countedItems || !items.length ? selectedIndex : undefined;
  return viewport(th, title, position, countedItems, selectedRowIndex, rows.length, columns, rowCount, index => {
    const row = rows[index];
    if (row === null) return pickerRule(th, columns);
    return typeof row === "string" ? sectionRow(th, row) : render(items[row!]!, row!);
  });
}

/** Keep the highest-priority lines that fit, in their original order. */
export function priorityLines(items: { text: string; priority: number }[], height: number): string[] {
  return items.map((item, index) => ({ ...item, index }))
    .sort((a, b) => b.priority - a.priority || a.index - b.index)
    .slice(0, Math.max(0, height))
    .sort((a, b) => a.index - b.index)
    .map(({ text }) => text);
}

export const cycle = (index: number, step: number, total: number) => (index + step + total) % total;
export type PanelAction = { key: string; label: string; matches: (data: string) => boolean; run: (data: string) => void; hint: number; repeatable?: boolean; optional?: boolean };

/** Build footer hints from the same actions that handle input. */
export function footerHints(th: Theme, actions: readonly PanelAction[], columns: number): string {
  const chip = (text: string) => th.style(` ${text} `, { fg: "accent", bg: "userMessageBg" });
  const visible = [...actions].filter(({ key }) => key !== "—").sort((a, b) => a.hint - b.hint);
  const required = visible.filter(action => !action.optional);
  const labeled = (list: PanelAction[]) => list.map(({ key, label }) => `${chip(key)} ${th.fg("muted", label)}`).join("   ");
  const chips = (list: PanelAction[]) => list.map(({ key }) => chip(key)).join(" ");
  const variants = [labeled(visible), ...(required.length < visible.length ? [labeled(required)] : []), chips(visible), ...(required.length < visible.length ? [chips(required)] : [])];
  return variants.find(text => visibleWidth(text) <= columns) ?? (required.length < visible.length ? required : visible).map(({ key }) => key).join(" ");
}

export type FooterHint = { action: PanelAction; active: boolean; labelWidth?: number };

/**
 * Footer hints in fixed groups split by `·`. Hints stay put across panel states: an unavailable one is
 * muted, not removed, and `trailing` sits at the right edge. Falls back to `footerHints` of the active
 * hints when the groups do not fit.
 */
export function groupedHints(th: Theme, groups: readonly (readonly FooterHint[])[], trailing: PanelAction, columns: number, trailingWidth = 0): string {
  const chip = ({ action, active }: FooterHint) => th.style(` ${action.key} `, { fg: active ? "accent" : "dim", bg: "userMessageBg" });
  const labeled = (hint: FooterHint) => `${chip(hint)} ${th.fg(hint.active ? "muted" : "dim", hint.action.label)}`;
  const padded = (hint: FooterHint) => labeled(hint) + " ".repeat(Math.max(0, (hint.labelWidth ?? 0) - visibleWidth(hint.action.label)));
  const visible = groups.map(group => group.filter(({ action }) => action.key !== "—")).filter(group => group.length);
  const tail = { action: trailing, active: true, labelWidth: trailingWidth };
  // Labels first, then bare keys; both keep every hint in place. The plain fallback is for very narrow panes.
  const variants = trailingWidth
    ? [[padded, "  ", "  ·  "], [labeled, "  ", "  ·  "], [labeled, " ", " · "], [chip, " ", " · "]] as const
    : [[labeled, "  ", "  ·  "], [chip, " ", " · "]] as const;
  for (const [hint, gap, divider] of variants) {
    const left = visible.map(group => group.map(hint).join(gap)).join(th.fg("border", divider));
    const spare = columns - visibleWidth(left) - visibleWidth(hint(tail));
    if (spare >= 3) return left + " ".repeat(spare) + hint(tail);
  }
  return footerHints(th, [...visible.flat().filter(({ active }) => active).map(({ action }) => action), trailing], columns);
}

/** Shared positions for Move/Choose, Enter, Back, Edit, and Esc across Slate pages. */
export function settingsHints(th: Theme, columns: number, move: FooterHint, enter: FooterHint,
  back: FooterHint, open: FooterHint, close: PanelAction): string {
  const pad = (hint: FooterHint, labelWidth: number) => ({ ...hint, labelWidth });
  return groupedHints(th, [[pad(move, 6), pad(enter, 6)], [pad(back, 8), pad(open, 8)]], close, columns, 5);
}

export const hint = (action: PanelAction, active = true): FooterHint => ({ action, active });
export const pageTitle = (th: Theme, name: string, embedded: boolean) => embedded ? `${th.fg("muted", "Slate ›")} ${name}` : `Slate ${name.toLowerCase()}`;

export type ValueSetting = {
  label: string; detail: string;
  labels: readonly string[]; current: () => number; value: () => string;
  edit: () => ValueEdit;
  /** The saved custom value, shown in the always-visible `Custom [ … ]` field. */
  custom?: { text: () => string; unit: string };
};

export type TypedValueSetting<T> = ValueSetting & { selection: (index?: number) => T };
export function valueSetting<T>(label: string, detail: string, options: readonly (readonly [T, string])[],
  read: () => T, apply: (value: T, preview: boolean) => boolean,
  custom?: { parse: (input: string) => { value: T } | undefined; format: (value: T) => string; unit?: string; initial: string; error: string },
): TypedValueSetting<T> {
  const customIndex = options.length;
  const labels = [...options.map(([, name]) => name), ...(custom ? ["Custom"] : [])];
  const indexOf = (value: T) => {
    const index = options.findIndex(([option]) => option === value);
    return index < 0 ? customIndex : index;
  };
  return {
    label, detail, labels, current: () => indexOf(read()),
    selection: index => index !== undefined && options[index] ? options[index][0] : read(),
    custom: custom && { unit: custom.unit ?? "", text: () => indexOf(read()) === customIndex ? custom.format(read()) : custom.initial },
    value: () => {
      const value = read();
      return options[indexOf(value)]?.[1] ?? (custom ? custom.format(value) + (custom.unit ?? "") : "—");
    },
    edit: () => {
      const original = read();
      const start = indexOf(original);
      const write = (index: number, preview: boolean, input?: string): boolean | undefined => {
        const option = options[index];
        if (option) return apply(option[0], preview);
        const parsed = input !== undefined ? custom?.parse(input) : undefined;
        return parsed ? apply(parsed.value, preview) : undefined;
      };
      return new ValueEdit(start, labels.length, write, () => {
        if (read() !== original) apply(original, true);
      }, custom && { index: customIndex, initial: start === customIndex ? custom.format(original) : custom.initial, error: custom.error, unit: custom.unit });
    },
  };
}

export class ValueEdit {
  index: number;
  input?: Input;
  error = "";
  readonly start: number;
  readonly restore: () => void;
  private count: number;
  private write: (index: number, preview: boolean, input?: string) => boolean | undefined;
  private custom?: { index: number; initial: string; error: string; unit?: string };
  get unit(): string { return this.custom?.unit ?? ""; }
  constructor(start: number, count: number, write: ValueEdit["write"], restore: ValueEdit["restore"], custom: ValueEdit["custom"]) {
    this.start = this.index = start;
    this.count = count; this.write = write; this.restore = restore; this.custom = custom;
    if (custom && start === custom.index) { this.input = new Input({ prompt: "" }); this.input.setValue(custom.initial); }
  }

  move(step: number): void {
    this.index = cycle(this.index, step, this.count);
    this.error = "";
    // The custom field takes typing as soon as it is highlighted; no extra Enter.
    if (this.index === this.custom?.index) {
      this.restore();
      this.input = new Input({ prompt: "" });
      this.input.setValue(this.custom.initial);
    } else {
      this.input = undefined;
      this.write(this.index, true);
    }
  }

  save(): boolean {
    if (this.input) {
      const saved = this.write(this.index, false, this.input.getValue());
      if (saved) return true;
      this.error = saved === undefined ? this.custom!.error : "Could not save this value.";
      return false;
    }
    if (this.index === this.start) this.restore();
    else if (!this.write(this.index, false)) this.restore();
    return true;
  }
}

export function valueRows(th: Theme, setting: ValueSetting, columns: number, edit?: ValueEdit): string[] {
  const customIndex = setting.custom ? setting.labels.length - 1 : -1;
  return setting.labels.map((name, index) => {
    const label = index === customIndex ? `${name}  [ ${setting.custom!.text().padEnd(3)} ]${setting.custom!.unit}` : name;
    const current = setting.current() === index;
    if (edit) {
      const text = index === edit.start && index !== edit.index && columns >= 20
        ? aligned(label, th.fg("dim", "saved"), columns - 2, 2, 5) : label;
      return focusRow(th, text, edit.index === index, true, columns);
    }
    return `  ${th.fg(current ? "accent" : "dim", current ? "●" : "○")} ${label}`;
  });
}

export function panelAction(key: string, label: string, hint: number, matches: PanelAction["matches"], run: PanelAction["run"], repeatable = false): PanelAction {
  return { key, label, hint, matches, run, repeatable };
}

export type PanelKeys = Pick<KeybindingsManager, "matches" | "getKeys" | "getUserBindings">;
const KEY_LABELS: Record<string, string> = { up: "↑", down: "↓", left: "←", right: "→", escape: "Esc", enter: "Enter", space: "Space", tab: "Tab" };
// Last resort when every standard candidate is shadowed by navigation or cancel. These chords are
// rarely bound; the footer shows them like any other hint, so the panel never loses Save or Open.
const LAST_RESORT_CONFIRM = "ctrl+enter";
const LAST_RESORT_OPEN = "ctrl+right";

function matchesBinding(data: string, key: string): boolean {
  const id = canonicalKey(key);
  return id !== undefined && matchesKey(data, id);
}

/** Host keybindings decoded once for both panels' actions and hints. */
export function selectionKeys(keys: PanelKeys) {
  const bindings = {
    up: keys.getKeys("tui.select.up"), down: keys.getKeys("tui.select.down"),
    confirm: keys.getKeys("tui.select.confirm"), cancel: keys.getKeys("tui.select.cancel").filter(key => key !== "ctrl+c"),
  };
  const label = (id: keyof typeof bindings) => bindings[id].map(key => KEY_LABELS[key] ?? shortcutLabel(key)).join("/");
  const up = label("up"), down = label("down");
  const nav = [...bindings.up, ...bindings.down];
  const back = ["left", "escape", "ctrl+c", ...bindings.cancel];
  const occupied = [...nav, ...back];
  const free = (key: string) => !keyTaken(key, occupied);
  const isNav = (data: string) => keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down");
  const explicitConfirm = keys.getUserBindings()["tui.select.confirm"] !== undefined;
  const explicitKeys = explicitConfirm ? bindings.confirm : [];
  const choose = (preferred: string[], fallback: string[], last: string) => {
    const primary = [...new Set(preferred)].filter(free);
    if (primary.length) return primary;
    const next = fallback.filter(free);
    return next.length ? next : [last].filter(free);
  };
  const confirmKeys = choose([...explicitKeys, "enter", "space"], ["tab"], LAST_RESORT_CONFIRM);
  const openKeys = choose(["right", ...explicitKeys, "enter"], ["space", "tab"], LAST_RESORT_OPEN);
  // Removal keeps its own key even when a nav binding shares a legacy byte (Ctrl+H vs Backspace).
  const named = (key: string, list: readonly string[]) => list.some(binding => sameKeyName(key, binding));
  const removeKeys = ["delete", "backspace"].filter(key => !named(key, occupied) && !named(key, explicitKeys));
  const shown = (key: string | undefined) => key ? (KEY_LABELS[key] ?? shortcutLabel(key)) : "—";
  const leftTaken = nav.some(key => canonicalKey(key) === canonicalKey("left"));
  const cancel = (data: string) => matchesKey(data, "escape") || keys.matches(data, "tui.select.cancel");
  // Pane switches for pickers whose confirm key inserts: never shadowed by nav, cancel or confirm.
  const paneKey = (candidates: string[]) => {
    const key = candidates.find(key => !keyTaken(key, [...nav, "escape", ...bindings.cancel, ...bindings.confirm]));
    return { label: shown(key), matches: (data: string) => key !== undefined && !isNav(data) && matchesBinding(data, key) };
  };
  return {
    nav: up === "↑" && down === "↓" ? "↑↓" : `${up || "—"}/${down || "—"}`,
    paneForward: paneKey(["right", "tab", "ctrl+right"]),
    paneBack: paneKey(["left", "shift+tab", "ctrl+left"]),
    confirm: shown(confirmKeys[0]),
    backLabel: leftTaken ? (label("cancel") || "Esc") : "←",
    confirmKeys,
    confirmUnavailable: confirmKeys.length === 0,
    openUnavailable: openKeys.length === 0,
    openLabel: shown(openKeys[0]),
    openConfirm: confirmKeys.find(key => keyTaken(key, openKeys)),
    cancel: label("cancel") || "Esc",
    matchesUp: (data: string) => keys.matches(data, "tui.select.up"),
    matchesDown: (data: string) => keys.matches(data, "tui.select.down"),
    matchesCancel: cancel,
    open: (data: string) => !isNav(data) && openKeys.some(key => matchesBinding(data, key)),
    confirms: (data: string) => !isNav(data) && confirmKeys.some(key => matchesBinding(data, key)),
    back: (data: string) => cancel(data) || (!leftTaken && matchesKey(data, "left")),
    remove: removeKeys,
    removeLabel: removeKeys[0] === "delete" ? "Del" : removeKeys[0] === "backspace" ? "Backspace" : undefined,
  };
}

export type SelectionKeys = ReturnType<typeof selectionKeys>;

export function moveAction(controls: SelectionKeys, hint: number, run: (step: number) => void, repeatable = false): PanelAction {
  return panelAction(controls.nav, "Move", hint,
    data => controls.matchesUp(data) || controls.matchesDown(data),
    data => run(controls.matchesUp(data) ? -1 : 1), repeatable);
}
