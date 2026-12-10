import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, parseColor, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { bottomAligned, compactPicker, fit, framedPicker, pickerBody, pickerGeometry, PICKER_OVERLAY, sectionRow, viewport } from "./picker-frame.ts";
import { aligned, cycle, focusRow, footerHints, hint, moveAction, pageTitle, panelAction, priorityLines, sectionedViewport, selectionKeys, settingsHints, valueRows, type PanelKeys, type SelectionKeys, type TypedValueSetting, type ValueEdit, type ValueSetting } from "./panel-focus.ts";
import {
  buildCatppuccinTheme, catppuccinThemeName, FLAVOR_LABELS, FLAVOR_SECTION,
  FLAVORS, STYLE_LABELS, stylesFor,
} from "./catppuccin.ts";
import { piLogoLines, piMinimalLogoLines } from "./header.ts";
import type { LogoStyle } from "./layout.ts";
import { SLATE_NATIVE_THEME } from "./install-defaults.ts";
import { slateTheme, slateThemeVars } from "./themes.ts";
import { progressFrame, WAVE_STEP_MS, type ProgressStyle } from "./working-wave.ts";

export type ThemeStyles = { logo?: TypedValueSetting<LogoStyle>; progress?: TypedValueSetting<ProgressStyle>; effortBorder?: ValueSetting };

export type ThemeVariant = { name: string; label: string; color?: string };
export type ThemeChoice = { label: string; variants: ThemeVariant[]; section?: string; family?: string };

/** Catppuccin flavor rows: one theme per flavor, with every palette that flavor ships. */
function flavorChoices(): ThemeChoice[] {
  return FLAVORS.map((flavor) => {
    const variants = stylesFor(flavor).map((style) => ({
      name: catppuccinThemeName(flavor, style),
      label: STYLE_LABELS[style],
      color: buildCatppuccinTheme(flavor, style).vars.accent,
    }));
    return {
      label: FLAVOR_LABELS[flavor],
      family: "Catppuccin",
      section: `Catppuccin · ${FLAVOR_SECTION[flavor]}`,
      variants,
    };
  });
}

export function slateThemeChoices(initial?: string): ThemeChoice[] {
  const selected = slateTheme(initial)?.name ?? initial;
  const choices: ThemeChoice[] = [
    { label: "System default", variants: [{ name: SLATE_NATIVE_THEME, label: "Terminal palette" }] },
    ...flavorChoices(),
    { label: "Tokyo Night", section: "Other", variants: [{ name: "tokyo-night", label: "Default", color: slateThemeVars("tokyo-night")?.accent }] },
    { label: "Black Metal", section: "Other", variants: [{ name: "black-metal", label: "Default", color: slateThemeVars("black-metal")?.accent }] },
  ];
  // A saved theme outside the shipped rows (an external theme) stays re-selectable.
  if (selected && !choices.some(choice => choice.variants.some(variant => variant.name === selected))) {
    choices.unshift({ label: selected, variants: [{ name: selected, label: "Current palette" }] });
  }
  return choices;
}

export const themeTitle = (choice: ThemeChoice | undefined) => !choice ? "No themes" : choice.family ? `${choice.family} ${choice.label}` : choice.label;

/** A single interaction; variant choices survive theme navigation without writing settings. */
export class ThemeSelector implements Component {
  private selected = 0;
  private right = false;
  private variants: number[];
  private error = "";
  private closed = false;
  private edit?: ValueEdit;
  private styleRows: { setting: ValueSetting; label: string; section: string }[];
  private styles: ThemeStyles;
  private embedded: boolean;
  private animationTimer?: ReturnType<typeof setInterval>;
  private animationTick = 0;

  private choices: ThemeChoice[];
  private tui: Pick<TUI, "requestRender" | "terminal">;
  private theme: () => Theme;
  private controls: SelectionKeys;
  private preview: (name: string) => string | undefined;
  private done: (name: string | undefined) => void;

  constructor(
    choices: ThemeChoice[], initial: string | undefined,
    tui: Pick<TUI, "requestRender" | "terminal">,
    theme: () => Theme, keys: PanelKeys,
    preview: (name: string) => string | undefined,
    done: (name: string | undefined) => void,
    options: { embedded?: boolean; styles?: ThemeStyles } = {},
  ) {
    this.embedded = !!options.embedded;
    this.styles = options.styles ?? {};
    this.styleRows = Object.values(this.styles).map(setting => ({ setting, label: setting.label, section: "Style" }));
    this.choices = choices; this.tui = tui; this.theme = theme; this.controls = selectionKeys(keys);
    this.preview = preview; this.done = done;
    const selected = slateTheme(initial)?.name ?? initial;
    this.variants = choices.map(choice => Math.max(0, choice.variants.findIndex(variant => variant.name === selected)));
    this.selected = Math.max(0, choices.findIndex(choice => choice.variants.some(variant => variant.name === selected)));
  }

  private current(): ThemeVariant | undefined { return this.choices[this.selected]?.variants[this.variants[this.selected] ?? 0]; }
  private choice(): ThemeChoice | undefined { return this.choices[this.selected]; }

  private style() { return this.styleRows[this.selected - this.choices.length]?.setting; }

  private stopAnimation(): void {
    clearInterval(this.animationTimer);
    this.animationTimer = undefined;
    this.animationTick = 0;
  }

  dispose(): void {
    this.stopAnimation();
    this.edit?.restore();
    this.edit = undefined;
    this.closed = true;
  }

  private finish(name?: string): void {
    if (this.closed) return;
    this.dispose();
    this.done(name);
  }

  private previewCurrent(): void {
    const current = this.current();
    if (!current) { this.error = ""; return; }
    this.error = this.preview(current.name) ?? "";
  }

  private moveTheme(step: number): void {
    const total = this.choices.length + this.styleRows.length;
    if (!total) return;
    this.selected = cycle(this.selected, step, total);
    if (this.style() !== this.styles.progress) this.stopAnimation();
    this.previewCurrent();
  }

  private moveVariant(step: number): void {
    const choice = this.choice();
    if (!choice || choice.variants.length <= 1) return;
    this.variants[this.selected] = cycle(this.variants[this.selected] ?? 0, step, choice.variants.length);
    this.previewCurrent();
  }

  private controlsForPane() {
    const style = this.style();
    const move = { ...moveAction(this.controls, 0, step => {
      if (this.edit) this.edit.move(step);
      else if (this.right) this.moveVariant(step);
      else this.moveTheme(step);
    }, true), label: this.right ? "Choose" : "Move" };
    const enterRight = () => { this.edit = style?.edit(); this.right = true; };
    const save = panelAction(this.controls.confirm, style && !this.right ? "Change" : "Save", 1, this.controls.confirms, () => {
      if (style) {
        if (!this.edit) enterRight();
        else if (this.edit.save()) { this.edit = undefined; this.right = false; }
      } else if (!this.error && this.current()) this.finish(this.current()!.name);
    });
    const open = panelAction(this.controls.openLabel, style ? "Edit" : "Palettes", 3, this.controls.open, enterRight);
    const back = panelAction(this.controls.backLabel, !this.right && this.embedded ? "Settings" : "Back", 2, this.controls.back, () => {
      if (!this.right) { this.finish(); return; }
      this.edit?.restore();
      this.edit = undefined;
      this.right = false;
    });
    const close = panelAction(this.controls.cancel, this.embedded ? "Back" : "Close", 4,
      this.controls.matchesCancel, () => { if (this.edit) back.run(""); else this.finish(); });
    return {
      move: hint(move, this.right ? (style?.labels.length ?? this.choice()?.variants.length ?? 0) > 1 : this.choices.length + this.styleRows.length > 1),
      save: hint(save, !!(style || this.current()) && !this.controls.confirmUnavailable && (this.right || !!style || this.controls.openLabel === "→")),
      back: hint(back, this.right || this.embedded), open: hint(open, !this.right && !!(style || this.choice())), close,
    };
  }

  private paletteRow(th: Theme, columns: number, index: number): string {
    const variant = this.choice()?.variants[index];
    if (!variant) return "";
    const selected = index === (this.variants[this.selected] ?? 0);
    const swatch = variant.color ? th.style("████", { fg: parseColor(variant.color) }) : th.fg("muted", "▒▒▒▒");
    const showHex = columns >= 32 && !!variant.color;
    const headWidth = Math.max(0, columns - 2 - 5);
    const label = selected ? th.fg(this.right ? "text" : "dim", variant.label) : variant.label;
    const cell = showHex ? aligned(label, th.fg("dim", variant.color!), headWidth, 2, 7) : fit(label, headWidth);
    return focusRow(th, `${swatch} ${cell}`, selected, this.right, columns);
  }

  private paletteViewport(th: Theme, columns: number, rows: number): string[] {
    const index = this.variants[this.selected] ?? 0;
    const variants = this.choice()?.variants ?? [];
    return viewport(th, "Palettes", index, variants.length, index, variants.length, columns, rows, i => this.paletteRow(th, columns, i));
  }

  handleInput(data: string): void {
    if (this.closed || isKeyRelease(data)) return;
    if (matchesKey(data, "ctrl+c")) { this.finish(undefined); return; }
    const { move, save, back, open, close } = this.controlsForPane();
    // If Right is remapped, give the fallback opener priority over list Save.
    const actions = [close, back, move, ...(this.controls.openLabel === "→" ? [save, open] : [open, save])];
    const action = actions.find(candidate => "action" in candidate ? candidate.active && candidate.action.matches(data) : candidate.matches(data));
    const binding = action && ("action" in action ? action.action : action);
    if (!binding || (isKeyRepeat(data) && !binding.repeatable)) return;
    binding.run(data);
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const th = this.theme();
    const { height, tiny, inner, bodyHeight } = pickerGeometry(width, this.tui.terminal.rows);
    const choice = this.choice();
    const current = this.current();
    const { move, save, back, open, close } = this.controlsForPane();
    const title = pageTitle(th, "Theme", this.embedded);
    const style = this.style();
    const index = this.variants[this.selected] ?? 0;
    const unavailable = this.right
      ? this.controls.confirmUnavailable ? "No save key available; adjust tui.select keybindings" : ""
      : this.controls.openUnavailable ? "No palette key available; adjust tui.select keybindings" : "";
    const footer = unavailable ? th.fg("error", `✕ ${unavailable}`)
      : style ? "" : !choice ? th.fg("error", "✕ No themes available")
        : !current ? th.fg("error", "✕ No palettes available")
          : this.error ? th.fg("error", `✕ ${this.error}`) : "";

    if (tiny) {
      this.stopAnimation();
      const actions = [move, save, back, open].filter(item => item.active && (item !== back || back.action.key !== close.key)).map(item => item.action);
      actions.push(close);
      const titleLine = this.right ? th.style(style?.label ?? themeTitle(choice), { fg: "accent", bold: true }) : title;
      const paletteLabel = current?.label ?? "No palettes";
      const fullLabel = `${themeTitle(choice)} · ${paletteLabel}`;
      const shortLabel = `${choice?.label ?? themeTitle(choice)} · ${paletteLabel}`;
      const shortIdentity = choice?.variants.length === 1 ? choice.label : `${index + 1}/${choice?.variants.length ?? 0}`;
      const compactLabel = `${shortIdentity} · ${paletteLabel}`;
      const compactFallback = choice?.variants.length === 1 && paletteLabel === "Default" ? choice.label : paletteLabel;
      const active = this.right
        ? focusRow(th, visibleWidth(compactLabel) <= width - 2 ? compactLabel : compactFallback, true, true, width)
        : focusRow(th, visibleWidth(fullLabel) <= width - 2 ? fullLabel : shortLabel, true, true, width);
      return compactPicker(priorityLines([
        { text: titleLine, priority: 2 },
        { text: style ? focusRow(th, this.edit ? style.labels[this.edit.index]! : style.label, true, true, width) : active, priority: 7 },
        ...(footer ? [{ text: footer, priority: 9 }] : []),
        { text: footerHints(th, actions, width), priority: 5 },
      ], height), width, height);
    }

    const hints = settingsHints(th, inner, move, save, back, open, close);
    const themeViewport = (columns: number, rows: number) => sectionedViewport(th, "Themes", [...this.choices, ...this.styleRows],
      this.selected, columns, rows, (row, index) => focusRow(th, row.label, index === this.selected, !this.right, columns), this.choices.length, "Style");
    let showAnimation = false;
    const { logo, progress } = this.styles;
    const detail = (columns: number, rows: number) => {
      if (style) {
        let options = valueRows(th, style, columns, this.edit);
        if (style === logo && columns >= 18 && rows >= 7) {
          options = valueRows(th, style, columns - 7, this.edit).flatMap((option, i) => {
            const [top, bottom] = logo.selection(i) === "original" ? piLogoLines(th) : piMinimalLogoLines(th);
            return [` ${top}  ${option}`, ` ${bottom}`];
          });
        }
        const title = th.style(style.label, { fg: "accent", bold: true });
        if (rows < options.length + 4) return compactPicker([title, ...options.slice(this.edit && rows <= options.length ? Math.max(0, this.edit.index - rows + 2) : 0)], columns, rows);
        const lines = [title, style.detail, "", sectionRow(th, "Options"), ...options];
        if (style === progress && rows >= lines.length + 3 && columns >= 17 && !this.closed) {
          showAnimation = true;
          this.animationTimer ??= setInterval(() => { this.animationTick++; this.tui.requestRender(); }, WAVE_STEP_MS);
          const frame = progressFrame(this.animationTick, columns - 9, progress.selection(this.edit?.index));
          return bottomAligned(lines, [sectionRow(th, "Preview"), `${th.fg("accent", frame)} ${th.fg("muted", "Working…")}`], columns, rows);
        }
        return compactPicker(lines, columns, rows);
      }
      if (!choice) return compactPicker([footer], columns, rows);
      const titleLine = th.style(themeTitle(choice), { fg: "accent", bold: true });
      if (rows < 5) return compactPicker([titleLine, this.paletteRow(th, columns, index)], columns, rows);
      const lines = [titleLine, "", ...this.paletteViewport(th, columns, rows - 2)];
      return compactPicker(lines, columns, rows);
    };
    const body = pickerBody(th, width, inner, bodyHeight, themeViewport, detail);
    if (!showAnimation) this.stopAnimation();
    return framedPicker(th, width, title, body, ["", hints, footer]);
  }

  invalidate(): void {} // Render uses the live theme and current terminal size; no styled cache.
}

export function themeInteraction(ctx: ExtensionContext, save: (name: string) => boolean, styles: ThemeStyles) {
  // ui.theme is Pi's live styling proxy, not a concrete Theme: its name changes
  // during previews and setTheme(proxy) can take the persistent string path.
  // Resolve through this host's API (not an imported Theme constructor, whose
  // identity can differ across Pi's bundled host and extension module loaders).
  const ui = ctx.ui;
  const originalName = ui.theme.name;
  const original = originalName ? ui.getTheme(originalName) : undefined;
  if (!original) {
    ui.notify("Could not snapshot the current theme. Run /reload before previewing.", "error");
    return;
  }
  let previewed = false;
  let panel: ThemeSelector | undefined;
  const restore = () => {
    panel?.dispose();
    if (!previewed) return;
    previewed = false;
    const result = ui.setTheme(original);
    if (!result.success) ui.notify(result.error ?? "Could not restore original theme", "error");
  };
  return {
    create: (tui: TUI, keys: PanelKeys, done: (name?: string) => void, embedded = false) => panel = new ThemeSelector(
      slateThemeChoices(originalName), originalName, tui, () => ui.theme, keys,
      name => {
        // Pi persists string setTheme calls. Theme instances preview without touching settings.
        const theme = ui.getTheme(name);
        if (!theme) return `Could not load ${name}. Run /reload.`;
        previewed = true;
        const result = ui.setTheme(theme);
        return result.success ? undefined : result.error ?? `Could not preview ${name}`;
      }, done, { embedded, styles }),
    finish: (name?: string) => {
      try { if (name && save(name)) previewed = false; }
      finally { restore(); }
    },
    restore,
  };
}

export async function selectSlateTheme(ctx: ExtensionContext, save: (name: string) => boolean, styles: ThemeStyles = {}): Promise<void> {
  if (ctx.mode !== "tui") { ctx.ui.notify("/theme requires interactive terminal mode", "error"); return; }
  const page = themeInteraction(ctx, save, styles);
  if (!page) return;
  try {
    page.finish(await ctx.ui.custom<string | undefined>((tui, _theme, keys, done) => page.create(tui, keys, done), PICKER_OVERLAY));
  } finally { page.restore(); }
}
