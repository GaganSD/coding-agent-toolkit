// Vendored from pi-slate/extensions/pi-slate/panel-focus.ts (the reference panel), with key handling
// trimmed to pi-tui's public API. Rows, footer hints, value editing and keys for any control panel.
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, visibleWidth, type KeyId, type KeybindingsManager } from "@earendil-works/pi-tui";
import { fit } from "./frame.js";

/** Join a flexible left cell and a fixed right cell. The right cell keeps its width when space is short. */
export function aligned(left: string, right: string, columns: number, gap: number, rightWidth: number): string {
  const width = Math.max(0, columns);
  const rightCol = Math.min(rightWidth, Math.max(0, width - gap));
  const gapWidth = rightCol ? gap : 0;
  const leftCol = Math.max(0, width - rightCol - gapWidth);
  return fit(left, leftCol) + " ".repeat(gapWidth) + fit(right, rightCol);
}

/** A list row whose cursor stays visible in both panes: text when this pane has focus, muted when not. */
export function focusRow(th: Theme, text: string, selected: boolean, focused: boolean, columns: number): string {
  const bodyWidth = Math.max(0, columns - 2);
  if (!selected) return `  ${fit(text, bodyWidth)}`;
  let body = fit(text, bodyWidth);
  // Clipping styled text inserts a full reset, which would punch through selectedBg.
  if (body.includes("\x1b[0m") || body.includes("\x1b[49m")) body = fit(stripVTControlCharacters(text), bodyWidth);
  const marker = th.fg(focused ? "text" : "muted", "›");
  return th.style(`${marker} ${th.style(body, { fg: "text", bold: focused })}`, { bg: "selectedBg" });
}

export const cycle = (index: number, step: number, total: number) => (index + step + total) % total;

export type PanelAction = { key: string; label: string; matches: (data: string) => boolean; run: (data: string) => void; hint: number; repeatable?: boolean };
export type FooterHint = { action: PanelAction; active: boolean; labelWidth?: number };

export function panelAction(key: string, label: string, hint: number, matches: PanelAction["matches"], run: PanelAction["run"], repeatable = false): PanelAction {
  return { key, label, hint, matches, run, repeatable };
}
/** An unavailable action stays in the footer, muted, so nothing shifts when focus moves. */
export const hint = (action: PanelAction, active = true): FooterHint => ({ action, active });

const chipOf = (th: Theme, key: string, active: boolean) => th.style(` ${key} `, { fg: active ? "accent" : "dim", bg: "userMessageBg" });

/** Plain fallback for very narrow panes: active hints only, labels first, then bare keys. */
export function footerHints(th: Theme, actions: readonly PanelAction[], columns: number): string {
  const visible = [...actions].filter(({ key }) => key !== "—").sort((a, b) => a.hint - b.hint);
  const labeled = visible.map(({ key, label }) => `${chipOf(th, key, true)} ${th.fg("muted", label)}`).join("   ");
  const chips = visible.map(({ key }) => chipOf(th, key, true)).join(" ");
  return [labeled, chips].find(text => visibleWidth(text) <= columns) ?? visible.map(({ key }) => key).join(" ");
}

/**
 * Footer hints in fixed groups split by `·`, with `trailing` (Close/Back) pinned to the right edge.
 * Hints keep their columns across panel states; pass `labelWidth` as the longest label a slot shows.
 */
export function groupedHints(th: Theme, groups: readonly (readonly FooterHint[])[], trailing: PanelAction, columns: number, trailingWidth = 0): string {
  const chip = ({ action, active }: FooterHint) => chipOf(th, action.key, active);
  const labeled = (h: FooterHint) => `${chip(h)} ${th.fg(h.active ? "muted" : "dim", h.action.label)}`;
  const padded = (h: FooterHint) => labeled(h) + " ".repeat(Math.max(0, (h.labelWidth ?? 0) - visibleWidth(h.action.label)));
  const visible = groups.map(group => group.filter(({ action }) => action.key !== "—")).filter(group => group.length);
  const tail: FooterHint = { action: trailing, active: true, labelWidth: trailingWidth };
  const variants = trailingWidth
    ? [[padded, "  ", "  ·  "], [labeled, "  ", "  ·  "], [labeled, " ", " · "], [chip, " ", " · "]] as const
    : [[labeled, "  ", "  ·  "], [chip, " ", " · "]] as const;
  for (const [render, gap, divider] of variants) {
    const left = visible.map(group => group.map(render).join(gap)).join(th.fg("border", divider));
    const spare = columns - visibleWidth(left) - visibleWidth(render(tail));
    if (spare >= 3) return left + " ".repeat(spare) + render(tail);
  }
  return footerHints(th, [...visible.flat().filter(({ active }) => active).map(({ action }) => action), trailing], columns);
}

/** The standard settings footer: [Move/Choose  Enter] · [Back  Edit/Open] ......... Esc Close/Back. */
export function settingsHints(th: Theme, columns: number, move: FooterHint, enter: FooterHint,
  back: FooterHint, open: FooterHint, close: PanelAction): string {
  const pad = (h: FooterHint, labelWidth: number) => ({ ...h, labelWidth });
  return groupedHints(th, [[pad(move, 6), pad(enter, 6)], [pad(back, 8), pad(open, 8)]], close, columns, 5);
}

/** `Brand settings` when opened on its own, `Brand › Page` when opened from the settings panel. */
export const pageTitle = (th: Theme, brand: string, name: string, embedded: boolean) =>
  embedded ? `${th.fg("muted", `${brand} ›`)} ${name}` : `${brand} ${name.toLowerCase()}`;

// ── Keys ────────────────────────────────────────────────────────────────────
// Every action reads the host's tui.select.* bindings. Never hard-code Enter/←/→ for an action
// a user can remap: Greptile found three such bugs in the reference panel.

export type PanelKeys = Pick<KeybindingsManager, "matches" | "getKeys">;
const KEY_LABELS: Record<string, string> = { up: "↑", down: "↓", left: "←", right: "→", escape: "Esc", enter: "Enter", space: "Space", tab: "Tab" };
const norm = (key: string) => key.toLowerCase().split("+").map(part => part === "return" ? "enter" : part === "esc" ? "escape" : part)
  .sort((a, b) => Number(!["ctrl", "shift", "alt", "super"].includes(a)) - Number(!["ctrl", "shift", "alt", "super"].includes(b)) || a.localeCompare(b)).join("+");
const taken = (key: string, list: readonly string[]) => list.some(other => norm(other) === norm(key));
export const keyLabel = (key: string | undefined) => !key ? "—"
  : KEY_LABELS[norm(key)] ?? norm(key).split("+").map(part => KEY_LABELS[part] ?? part[0]!.toUpperCase() + part.slice(1)).join("+");

/** Decode the host bindings once per panel; actions and footer labels both come from here. */
export function selectionKeys(keys: PanelKeys) {
  const up = keys.getKeys("tui.select.up"), down = keys.getKeys("tui.select.down");
  const confirm = keys.getKeys("tui.select.confirm");
  const cancelKeys = keys.getKeys("tui.select.cancel").filter(key => key !== "ctrl+c");
  const nav = [...up, ...down];
  const isNav = (data: string) => keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down");
  const cancel = (data: string) => matchesKey(data, "escape") || keys.matches(data, "tui.select.cancel");
  const first = (candidates: string[], blocked: string[]) => candidates.find(key => !taken(key, blocked));
  const matcher = (key: string | undefined) => (data: string) => key !== undefined && !isNav(data) && matchesKey(data, norm(key) as KeyId);
  // Open (→) and Back (←) fall back to Tab / Shift+Tab when navigation, cancel or confirm owns the arrows.
  const blocked = [...nav, "escape", ...cancelKeys];
  const openKey = first(["right", "tab", "ctrl+right"], [...blocked, ...confirm]);
  const backKey = first(["left", "shift+tab", "ctrl+left"], [...blocked, ...confirm]);
  // Every usable configured confirm key works; the footer shows the first.
  const confirmKeys: string[] = confirm.filter(key => !taken(key, blocked));
  if (!confirmKeys.length) { const fallback = first(["enter", "ctrl+enter"], blocked); if (fallback) confirmKeys.push(fallback); }
  return {
    nav: up.length === 1 && down.length === 1 && norm(up[0]!) === "up" && norm(down[0]!) === "down" ? "↑↓" : `${keyLabel(up[0])}/${keyLabel(down[0])}`,
    matchesUp: (data: string) => keys.matches(data, "tui.select.up"),
    matchesDown: (data: string) => keys.matches(data, "tui.select.down"),
    confirm: keyLabel(confirmKeys[0]), confirms: (data: string) => confirmKeys.some(key => matcher(key)(data)),
    openLabel: keyLabel(openKey), open: matcher(openKey),
    backLabel: keyLabel(backKey), back: (data: string) => matcher(backKey)(data),
    cancel: keyLabel(cancelKeys[0] ?? "escape"), matchesCancel: cancel,
  };
}
export type SelectionKeys = ReturnType<typeof selectionKeys>;

export function moveAction(controls: SelectionKeys, hintSlot: number, run: (step: number) => void, label = "Move"): PanelAction {
  return panelAction(controls.nav, label, hintSlot, data => controls.matchesUp(data) || controls.matchesDown(data),
    data => run(controls.matchesUp(data) ? -1 : 1), true);
}

// ── Value settings ──────────────────────────────────────────────────────────
// Options are listed in the right pane. Moving previews in memory; Enter saves; Back/Esc restores.

export type ValueSetting = {
  label: string; detail: string; labels: readonly string[];
  current: () => number; edit: () => ValueEdit;
  /** The saved custom value, always visible as `Custom  [ 15  ]%`. */
  custom?: { text: () => string; unit: string } | undefined;
};

/**
 * `apply(value, preview)`: preview=true must only change what is on screen (never write to disk);
 * preview=false saves. Return false when the value could not be applied.
 */
export function valueSetting<T>(label: string, detail: string, options: readonly (readonly [T, string])[],
  read: () => T, apply: (value: T, preview: boolean) => boolean,
  custom?: { parse: (input: string) => { value: T } | undefined; format: (value: T) => string; unit?: string | undefined; initial: string; error: string },
): ValueSetting {
  const customIndex = options.length;
  const labels = [...options.map(([, name]) => name), ...(custom ? ["Custom"] : [])];
  const indexOf = (value: T) => {
    const index = options.findIndex(([option]) => option === value);
    return index < 0 ? customIndex : index;
  };
  return {
    label, detail, labels, current: () => indexOf(read()),
    custom: custom && { unit: custom.unit ?? "", text: () => indexOf(read()) === customIndex ? custom.format(read()) : custom.initial },
    edit: () => {
      const original = read();
      const start = indexOf(original);
      const write = (index: number, preview: boolean, input?: string): boolean | undefined => {
        const option = options[index];
        if (option) return apply(option[0], preview);
        const parsed = input !== undefined ? custom?.parse(input) : undefined;
        return parsed ? apply(parsed.value, preview) : undefined;
      };
      return new ValueEdit(start, labels.length, write, () => { if (read() !== original) apply(original, true); },
        custom && { index: customIndex, initial: start === customIndex ? custom.format(original) : custom.initial, error: custom.error, unit: custom.unit });
    },
  };
}

export class ValueEdit {
  index: number;
  input?: Input | undefined;
  error = "";
  readonly start: number;
  readonly savedCustom?: string | undefined;
  readonly restore: () => void;
  private count: number;
  private write: (index: number, preview: boolean, input?: string) => boolean | undefined;
  private custom?: { index: number; initial: string; error: string; unit?: string | undefined } | undefined;
  get unit(): string { return this.custom?.unit ?? ""; }
  constructor(start: number, count: number, write: ValueEdit["write"], restore: () => void, custom: ValueEdit["custom"]) {
    this.start = this.index = start;
    this.count = count; this.write = write; this.restore = restore; this.custom = custom;
    this.savedCustom = custom && start === custom.index ? custom.initial : undefined;
    if (custom && start === custom.index) this.openInput();
  }
  private openInput(): void { this.input = new Input({ prompt: "" }); this.input.setValue(this.custom!.initial); }

  move(step: number): void {
    this.index = cycle(this.index, step, this.count);
    this.error = "";
    // The custom field takes typing as soon as it is highlighted; no extra Enter.
    if (this.index === this.custom?.index) { this.restore(); this.openInput(); }
    else { this.input = undefined; this.write(this.index, true); }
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

/** Option rows: `● saved` / `○ other` at rest; a moving cursor with a dim `saved` tag while editing. */
export function valueRows(th: Theme, setting: ValueSetting, columns: number, edit?: ValueEdit): string[] {
  const customIndex = setting.custom ? setting.labels.length - 1 : -1;
  return setting.labels.map((name, index) => {
    const customText = edit?.savedCustom ?? setting.custom!.text();
    const label = index === customIndex ? `${name}  [ ${customText.padEnd(3)} ]${setting.custom!.unit}` : name;
    const current = setting.current() === index;
    if (edit) {
      const text = index === edit.start && index !== edit.index && columns >= 20 ? aligned(label, th.fg("dim", "saved"), columns - 2, 2, 5) : label;
      return focusRow(th, text, edit.index === index, true, columns);
    }
    return `  ${th.fg(current ? "accent" : "dim", current ? "●" : "○")} ${label}`;
  });
}
