// Based on pi-slate's settings panel template (example-panel.ts). Layout, footer and keys stay as shipped.
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, isKeyRelease, isKeyRepeat, matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import { compactPicker, fit, framedPicker, pickerBody, pickerGeometry, PICKER_OVERLAY, sectionRow, viewport } from "./control-panel/frame.ts";
import { cycle, focusRow, hint, moveAction, panelAction, selectionKeys, settingsHints, valueRows, valueSetting, type PanelKeys, type ValueEdit, type ValueSetting } from "./control-panel/panel.ts";
import { BOUNDS, DEFAULT_CONFIG } from "../config.ts";
import { loadSubagentSettings, saveGlobalSetting, type SettingKey, type SettingsState } from "../settings.ts";
import { safeText } from "../presentation.ts";
import { errorText } from "../types.ts";

export type SettingsRow = {
  section?: string;
  label: string;
  detail: string;
  aliases?: string;
  setting: ValueSetting;
};

const CONCURRENT = [[1, "1"], [2, "2"], [4, "4"]] as const;
const RUNS = [[16, "16"], [32, "32"], [64, "64"]] as const;
const TIMEOUT = [[15 * 60000, "15 min"], [30 * 60000, "30 min"], [60 * 60000, "60 min"]] as const;

function integerCustom(key: "maxConcurrent" | "maxRuns") {
  const [min, max] = BOUNDS[key];
  return {
    parse: (input: string) => {
      const text = input.trim();
      if (!/^\d+$/.test(text)) return undefined;
      const value = Number(text);
      return Number.isSafeInteger(value) && value >= min && value <= max ? { value } : undefined;
    },
    format: (value: number) => String(value),
    initial: String(DEFAULT_CONFIG[key]),
    error: `Enter ${min} to ${max}.`,
  };
}

const MIN_MINUTES_MS = BOUNDS.timeoutMs[0], MAX_MINUTES_MS = BOUNDS.timeoutMs[1];
const formatMinutes = (ms: number) => String(Number((ms / 60000).toPrecision(12)));
const timeoutCustom = {
  parse: (input: string) => {
    const text = input.trim();
    if (!/^\d+(?:\.\d+)?$/.test(text)) return undefined;
    const minutes = Number(text);
    if (!Number.isFinite(minutes)) return undefined;
    const value = Math.round(minutes * 60000);
    return Number.isSafeInteger(value) && value >= MIN_MINUTES_MS && value <= MAX_MINUTES_MS ? { value } : undefined;
  },
  format: formatMinutes,
  unit: " min",
  initial: formatMinutes(DEFAULT_CONFIG.timeoutMs),
  error: `Enter ${MIN_MINUTES_MS / 1000} second to ${MAX_MINUTES_MS / 60000} minutes.`,
};

export function buildSettingsRows(state: SettingsState, agentDir: string): SettingsRow[] {
  const detail = (key: SettingKey, text: string) => state.overrides.has(key)
    ? `${text} Project settings override this value.` : text;
  const apply = (key: SettingKey) => (value: number, preview: boolean) => {
    if (preview) { state.values[key] = value; return true; }
    saveGlobalSetting(agentDir, key, value);
    state.values[key] = value;
    return true;
  };
  const concurrentDetail = "Most sub-agents that can run at once.";
  const runsDetail = "Most sub-agents that can launch in one session.";
  const timeoutDetail = "Longest a run can take, in minutes.";
  return [
    { section: "Settings · requires /reload", label: "Concurrent sub-agents", detail: detail("maxConcurrent", concurrentDetail),
      aliases: "maxConcurrent concurrency parallel", setting: valueSetting("Concurrent sub-agents", concurrentDetail, CONCURRENT,
        () => state.values.maxConcurrent, apply("maxConcurrent"), integerCustom("maxConcurrent")) },
    { section: "Settings · requires /reload", label: "Launches per session", detail: detail("maxRuns", runsDetail),
      aliases: "maxRuns limits budget", setting: valueSetting("Launches per session", runsDetail, RUNS,
        () => state.values.maxRuns, apply("maxRuns"), integerCustom("maxRuns")) },
    { section: "Settings · requires /reload", label: "Run time limit", detail: detail("timeoutMs", timeoutDetail),
      aliases: "timeoutMs timeout deadline minutes", setting: valueSetting("Run time limit", timeoutDetail, TIMEOUT,
        () => state.values.timeoutMs, apply("timeoutMs"), timeoutCustom) },
  ];
}

export class SubagentSettingsPanel implements Component {
  private search = new Input({ prompt: "" });
  private selected = 0;
  private focusedPanel = false;
  private closed = false;
  private edit?: ValueEdit;
  private error?: string;
  private matches: SettingsRow[];
  private controls: ReturnType<typeof selectionKeys>;
  private spaceOnlyConfirm: boolean;
  private title: string;
  private rows: SettingsRow[];
  private tui: Pick<TUI, "terminal" | "requestRender">;
  private theme: () => Theme;
  private close: () => void;

  // Plain fields, not parameter properties: Pi loads extensions with type stripping only.
  constructor(title: string, rows: SettingsRow[], tui: SubagentSettingsPanel["tui"], theme: () => Theme, keys: PanelKeys, close: () => void) {
    this.title = title; this.rows = this.matches = rows; this.tui = tui; this.theme = theme; this.close = close;
    this.controls = selectionKeys(keys);
    const confirm = keys.getKeys("tui.select.confirm");
    this.spaceOnlyConfirm = confirm.length > 0 && confirm.every(key => key.toLowerCase() === "space");
  }

  private searchAtEnd(): boolean {
    const input = this.search as unknown as { cursor?: number };
    const length = this.search.getValue().length;
    return length === 0 || (input.cursor ?? length) >= length;
  }

  get focused(): boolean { return this.focusedPanel; }
  set focused(value: boolean) {
    this.focusedPanel = value;
    this.search.focused = value && !this.edit;
    if (this.edit?.input) this.edit.input.focused = value;
  }
  invalidate(): void { this.search.invalidate(); this.edit?.input?.invalidate(); }

  /** Idempotent: restores any unsaved preview and always settles the caller, however the overlay closes. */
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.edit?.restore(); this.edit = undefined; }
    finally { this.close(); }
  }

  /** One list of actions drives both input handling and the footer, so hints never lie. */
  private actions() {
    const row = this.matches[this.selected];
    const edit = this.edit;
    const typed = (data: string) => matchesKey(data, "space"); // Space belongs to the search box.
    const move = moveAction(this.controls, 0, step => {
      this.error = undefined;
      if (edit) edit.move(step); else if (this.matches.length) this.selected = cycle(this.selected, step, this.matches.length);
    }, edit ? "Choose" : "Move");
    const activate = () => { this.error = undefined; if (row) this.edit = row.setting.edit(); };
    const openReady = !edit && !!row && (this.controls.openLabel !== "→" || this.searchAtEnd());
    const confirm = panelAction(this.controls.confirm, edit ? "Save" : "Change", 1,
      data => this.controls.confirms(data) && (!typed(data) || !!edit), () => {
        if (!edit) activate();
        else {
          this.error = undefined;
          try { if (edit.save()) { this.edit = undefined; this.error = undefined; } }
          catch (error) { edit.error = ""; this.error = safeText(errorText(error), 600); }
        }
      });
    const back = panelAction(this.controls.backLabel, "Back", 2, this.controls.back, () => { this.error = undefined; edit?.restore(); this.edit = undefined; });
    const open = panelAction(this.controls.openLabel, "Edit", 3, data => openReady && this.controls.open(data) && !typed(data), activate);
    const close = panelAction(this.controls.cancel, "Close", 4, this.controls.matchesCancel, () => { if (edit) back.run(""); else this.dispose(); });
    return {
      move: hint(move, edit ? true : this.matches.length > 1), confirm: hint(confirm, !!row && (!!edit || !this.spaceOnlyConfirm)),
      back: hint(back, !!edit && !edit.input), open: hint(open, openReady), close,
    };
  }

  handleInput(data: string): void {
    if (this.closed || isKeyRelease(data)) return;
    if (matchesKey(data, "ctrl+c")) { this.dispose(); return; }
    const { move, confirm, back, open, close } = this.actions();
    // Close first, then movement: a remapped cancel or nav key must never save or open.
    const actions = this.edit?.input ? [hint(close), move, confirm, open] : [hint(close), move, confirm, back, open];
    const action = actions.find(({ action, active }) => active && action.matches(data))?.action;
    if (action) { if (!isKeyRepeat(data) || action.repeatable) action.run(data); }
    else if (this.edit?.input) this.edit.input.handleInput(data);
    else if (!this.edit) {
      const before = this.search.getValue();
      this.search.handleInput(data);
      const query = this.search.getValue().trim().toLowerCase();
      if (before !== this.search.getValue()) {
        this.error = undefined;
        this.matches = this.rows.filter(row => [row.label, row.detail, row.aliases].some(text => text?.toLowerCase().includes(query)));
        this.selected = 0;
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

  /** Right pane: accent title, one-line detail, options, and any save error. */
  private details(th: Theme, row: SettingsRow | undefined, columns: number, rows: number): string[] {
    if (!row) return compactPicker(["Try another search."], columns, rows);
    const title = th.style(row.label, { fg: "accent", bold: true });
    if (rows <= 1) return compactPicker([title], columns, rows);
    const edit = this.edit;
    const values = valueRows(th, row.setting, columns, edit);
    if (edit?.input) {
      const value = edit.input.getValue();
      const prefix = "› Custom  [ ", suffix = ` ]${value.endsWith(edit.unit) ? "" : edit.unit}`;
      const size = Math.max(3, Math.min(10, visibleWidth(value) + 1));
      values[edit.index] = th.style(prefix + (edit.input.render(size)[0] ?? "") + suffix, { bg: "selectedBg" });
    }
    const errors = [
      ...(edit?.error ? wrapTextWithAnsi(th.fg("error", `  ${edit.error}`), columns) : []),
      ...(this.error ? wrapTextWithAnsi(th.fg("error", this.error), columns) : []),
    ];
    const detail = wrapTextWithAnsi(row.detail, columns);
    const normal = [title, ...detail, "", ...values, ...errors];
    if (normal.length <= rows) return compactPicker(normal, columns, rows);
    // Short pane: drop the blank and keep the selected option and errors visible.
    const lines = [title, fit(row.detail, columns)];
    let budget = Math.max(0, rows - lines.length);
    const shownErrors = errors.slice(0, Math.max(0, budget - 1));
    budget -= shownErrors.length;
    const selected = edit?.index ?? Math.min(row.setting.current(), values.length - 1);
    const count = Math.min(values.length, Math.max(1, budget));
    const start = Math.max(0, Math.min(selected - Math.floor(count / 2), values.length - count));
    lines.push(...values.slice(start, start + count), ...shownErrors);
    return compactPicker(lines, columns, rows);
  }

  render(width: number): readonly string[] {
    const th = this.theme();
    const { height, tiny, inner, bodyHeight } = pickerGeometry(width, this.tui.terminal.rows);
    const row = this.matches[this.selected];
    if (tiny) return compactPicker(this.edit ? this.details(th, row, width, height)
      : [this.searchLine(th, width), row?.label ?? "No matching settings", this.title], width, height);
    const list = (columns: number, rows: number) => {
      // `── Section` groups. Labels only: no values on the left.
      const entries: (string | number)[] = [];
      this.matches.forEach((item, index) => {
        if (item.section && item.section !== this.matches[index - 1]?.section) entries.push(item.section);
        entries.push(index);
      });
      return viewport(th, "", this.selected, this.matches.length, entries.indexOf(this.selected), entries.length || 1, columns, rows, index => {
        const entry = entries[index];
        if (typeof entry === "string") return sectionRow(th, entry);
        if (entry === undefined) return th.fg("muted", "No matching settings");
        const item = this.matches[entry]!;
        return focusRow(th, item.label, entry === this.selected, !this.edit, columns);
      }, true);
    };
    const { move, confirm, back, open, close } = this.actions();
    const body = pickerBody(th, width, inner, bodyHeight - 1, list, (columns, rows) => this.details(th, row, columns, rows), 0.4);
    return framedPicker(th, width, this.title, [this.searchLine(th, inner), ...body], ["", settingsHints(th, inner, move, confirm, back, open, close), ""]);
  }
}

/** Open `/subagents settings`; reads settings but never creates a run host. */
export async function openSubagentSettings(ctx: ExtensionContext, agentDir: string): Promise<void> {
  const state = loadSubagentSettings(ctx.cwd, agentDir, ctx.isProjectTrusted());
  const rows = buildSettingsRows(state, agentDir);
  await ctx.ui.custom<void>((tui, theme, keys, done) =>
    new SubagentSettingsPanel("Subagents settings", rows, tui, () => theme, keys, () => done()), PICKER_OVERLAY);
}
