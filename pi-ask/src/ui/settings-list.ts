import { homedir } from "node:os";
import { sep } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Input, isKeyRelease, isKeyRepeat, matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import { DEFAULT_ASK_CONFIG, normalizeAskConfig } from "../config/defaults.ts";
import type { AskConfig } from "../config/schema.ts";
import type { AskConfigNotice } from "../config/store.ts";
import { getAskContextBindings, matchesBinding } from "../constants/keymaps.ts";
import { bottomAligned, compactPicker, fit, framedPicker, pickerBody, pickerGeometry, sectionRow, viewport } from "./control-panel/frame.ts";
import { cycle, focusRow, hint, moveAction, panelAction, selectionKeys, settingsHints, valueRows, valueSetting, type PanelKeys, type ValueEdit, type ValueSetting } from "./control-panel/panel.ts";

type Row = {
	section: string;
	label: string;
	detail: string;
	aliases?: string;
	setting?: ValueSetting;
	open?: () => void;
};

export interface AskSettingsListOptions {
	configPath: string;
	notice?: AskConfigNotice;
	onClose: () => void;
	onSave: (config: AskConfig, overwriteInvalid?: boolean) => Promise<AskConfig>;
	savedConfig: AskConfig;
	tui: Pick<TUI, "terminal" | "requestRender">;
}

const LIVE_SECTION = "Live settings";
const RELOAD_SECTION = "Agent tool · requires /reload";
const ACTIONS_SECTION = "Actions";
const RESET_CONFIRM = "Press again to confirm reset to defaults.";

/** Feed pi-ask's own settingsModal keymaps into the template's selection controls. */
function settingsKeys(config: AskConfig): PanelKeys {
	const bindings = getAskContextBindings(config, "settingsModal");
	const binding = (id: string) => {
		if (id === "tui.select.up") return bindings.previousOption;
		if (id === "tui.select.down") return bindings.nextOption;
		if (id === "tui.select.confirm") return bindings.toggle;
		if (id === "tui.select.cancel") return bindings.close;
		return undefined;
	};
	const getKeys = ((id: string) => {
		const keys = [...(binding(id)?.keys ?? [])];
		// Advertise a usable confirm key; space is only for the list when it is the sole binding.
		return id === "tui.select.confirm" ? [...keys.filter(key => key !== "space"), ...keys.filter(key => key === "space")] : keys;
	}) as PanelKeys["getKeys"];
	const matches: PanelKeys["matches"] = (data, id) => {
		const found = binding(id);
		return found ? matchesBinding(data, found) : false;
	};
	return { getKeys, matches };
}

export class AskSettingsList implements Component {
	private search = new Input({ prompt: "" });
	private selected = 0;
	private focusedPanel = false;
	private closed = false;
	private edit?: ValueEdit;
	private resetArmed = false;
	private saveId = 0;
	private config: AskConfig;
	private savedConfig: AskConfig;
	private error?: string;
	private notice?: AskConfigNotice;
	private controls: ReturnType<typeof selectionKeys>;
	private rows: Row[];
	private matches: Row[];
	private readonly configPath: string;
	private readonly onClose: () => void;
	private readonly onSave: AskSettingsListOptions["onSave"];
	private readonly theme: Theme;
	private readonly tui: AskSettingsListOptions["tui"];

	constructor(theme: Theme, options: AskSettingsListOptions) {
		this.theme = theme;
		this.config = this.savedConfig = options.savedConfig;
		this.configPath = options.configPath;
		this.notice = options.notice;
		this.onClose = options.onClose;
		this.onSave = options.onSave;
		this.tui = options.tui;
		this.controls = selectionKeys(settingsKeys(this.config));
		this.rows = this.matches = this.buildRows();
	}

	private buildRows(): Row[] {
		const expiryMinimum = {
			label: "Expiry minimum",
			detail: "Shortest time limit a question can request, in seconds.",
		};
		const toggle = (
			section: string,
			label: string,
			detail: string,
			aliases: string,
			read: () => boolean,
			update: (config: AskConfig, enabled: boolean) => AskConfig
		): Row => ({
			section, label, detail, aliases,
			setting: valueSetting<boolean>(label, detail, [[false, "Off"], [true, "On"]] as const,
				read, (enabled, preview) => this.applyConfig(update(this.config, enabled), preview)),
		});
		return [
			toggle(LIVE_SECTION, "Auto-submit",
				"Submit completed ask flows when no question or option notes were added.",
				"auto submit answered notes", () => this.config.behaviour.autoSubmitWhenAnsweredWithoutNotes,
				(config, enabled) => ({ ...config, behaviour: { ...config.behaviour, autoSubmitWhenAnsweredWithoutNotes: enabled } })),
			toggle(LIVE_SECTION, "Confirm dismiss",
				"Require a second cancel or dismiss action before discarding answered or drafted ask content.",
				"dirty discard cancel", () => this.config.behaviour.confirmDismissWhenDirty,
				(config, enabled) => ({ ...config, behaviour: { ...config.behaviour, confirmDismissWhenDirty: enabled } })),
			toggle(LIVE_SECTION, "Double-press shortcuts",
				"Require pressing 1 or 2 twice on the review tab before triggering Submit or Cancel.",
				"review review shortcuts confirm", () => this.config.behaviour.doublePressReviewShortcuts,
				(config, enabled) => ({ ...config, behaviour: { ...config.behaviour, doublePressReviewShortcuts: enabled } })),
			toggle(LIVE_SECTION, "Notifications",
				"Emit one external notification when the ask flow opens and waits for input.",
				"bell notify channels", () => this.config.notifications.enabled,
				(config, enabled) => ({ ...config, notifications: { ...config.notifications, enabled } })),
			toggle(LIVE_SECTION, "Footer hints",
				"Show keymap hints at the bottom of the ask flow.",
				"footer keymap hints", () => this.config.behaviour.showFooterHints,
				(config, enabled) => ({ ...config, behaviour: { ...config.behaviour, showFooterHints: enabled } })),
			toggle(RELOAD_SECTION, "Background questions",
				"Let the agent ask in the background and keep working while the question waits.",
				"background async queue", () => this.config.behaviour.background,
				(config, enabled) => ({ ...config, behaviour: { ...config.behaviour, background: enabled } })),
			toggle(RELOAD_SECTION, "Question expiry",
				"Let the agent set a time limit with a declared fallback when you do not answer.",
				"expire timeout fallback", () => this.config.expiry.enabled,
				(config, enabled) => ({ ...config, expiry: { ...config.expiry, enabled } })),
			{
				section: RELOAD_SECTION,
				...expiryMinimum,
				aliases: "timeout floor minimum seconds custom",
				setting: valueSetting<number>(expiryMinimum.label, expiryMinimum.detail,
					[[30, "30 sec"], [60, "1 min"], [300, "5 min"]] as const,
					() => this.config.expiry.minSeconds,
					(value, preview) => this.applyConfig({ ...this.config, expiry: { ...this.config.expiry, minSeconds: value } }, preview),
					{
						parse: text => {
							const trimmed = text.trim();
							const value = Number(trimmed);
							return trimmed && Number.isFinite(value) && value > 0 ? { value } : undefined;
						},
						format: String, unit: "s", initial: "45", error: "Enter seconds greater than 0.",
					}),
			},
			{
				section: ACTIONS_SECTION,
				label: "Reset config to defaults",
				detail: "Reset behaviour, keymaps, notifications and extraction settings to defaults. Choose again to confirm.",
				aliases: "reset restore default",
				open: () => this.requestReset(),
			},
		];
	}

	private get spaceOnlyConfirm(): boolean {
		const keys = this.config.keymaps.settingsModal.toggle;
		return keys.length === 1 && keys[0] === "space";
	}

	private get searchAtEnd(): boolean {
		const value = this.search.getValue();
		return value.length === 0 || (this.search as unknown as { cursor: number }).cursor >= value.length;
	}

	get focused(): boolean { return this.focusedPanel; }
	set focused(value: boolean) {
		this.focusedPanel = value;
		this.search.focused = value && !this.edit;
		if (this.edit?.input) this.edit.input.focused = value;
	}
	invalidate(): void { this.search.invalidate(); this.edit?.input?.invalidate(); }

	/** Idempotent: restores unsaved previews and always settles the overlay. */
	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		try { this.edit?.restore(); this.edit = undefined; }
		finally { this.onClose(); }
	}

	private actions() {
		const row = this.matches[this.selected];
		const edit = this.edit;
		const blockSpace = !this.spaceOnlyConfirm && (!edit || !!edit.input);
		const typed = (data: string) => matchesKey(data, "space") && blockSpace;
		const rightBlocked = !edit && this.controls.openLabel === "→" && !this.searchAtEnd;
		const move = moveAction(this.controls, 0, step => {
			if (edit) edit.move(step);
			else if (this.matches.length) {
				this.selected = cycle(this.selected, step, this.matches.length);
				this.resetArmed = false;
			}
		}, edit ? "Choose" : "Move");
		const activate = () => {
			if (row?.open) row.open();
			else if (row?.setting) this.edit = row.setting.edit();
		};
		const confirm = panelAction(this.controls.confirm, edit ? "Save" : row?.open ? "Reset" : "Change", 1,
			data => this.controls.confirms(data) && !typed(data),
			() => { if (!edit) activate(); else if (edit.save()) this.edit = undefined; });
		const back = panelAction(this.controls.backLabel, "Back", 2, this.controls.back, () => {
			edit?.restore(); this.edit = undefined; this.resetArmed = false;
		});
		const open = panelAction(this.controls.openLabel, row?.open ? "Reset" : "Edit", 3,
			data => this.controls.open(data) && !typed(data), activate);
		const close = panelAction(this.controls.cancel, "Close", 4, this.controls.matchesCancel,
			() => { if (edit) back.run(""); else this.dispose(); });
		return {
			move: hint(move, edit ? true : this.matches.length > 1),
			confirm: hint(confirm, !!row),
			back: hint(back, !!edit && !edit.input),
			open: hint(open, !edit && !!row && !rightBlocked),
			close,
		};
	}

	handleInput(data: string): void {
		if (this.closed || isKeyRelease(data)) return;
		if (matchesKey(data, "ctrl+c")) { this.dispose(); return; }
		const { move, confirm, back, open, close } = this.actions();
		// Close first, then movement: a remapped cancel or nav key must never save or open.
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
				this.resetArmed = false;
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

	private details(th: Theme, row: Row | undefined, columns: number, rows: number): string[] {
		if (!row) return compactPicker(["Try another search."], columns, rows);
		const title = th.style(row.label, { fg: "accent", bold: true });
		const detailLines = wrapTextWithAnsi(row.detail, columns);
		const status: string[] = [];
		if (this.notice) {
			const tone = this.notice.kind === "success" ? "accent" : this.notice.kind === "error" ? "error" : "warning";
			status.push(...wrapTextWithAnsi(th.fg(tone, this.notice.text), columns));
		}
		if (this.error) status.push(...wrapTextWithAnsi(th.fg("error", this.error), columns));
		const home = homedir();
		const shownPath = this.configPath === home ? "~" : this.configPath.startsWith(`${home}${sep}`) ? `~${this.configPath.slice(home.length)}` : this.configPath;
		const bottom = [...status, ...wrapTextWithAnsi(th.fg("dim", shownPath), columns)];
		const layout = (top: string[], foot: string[]): string[] | undefined => {
			if (top.length + foot.length > rows) return;
			return rows - top.length - foot.length >= 1
				? bottomAligned(top, foot, columns, rows)
				: compactPicker([...top, ...foot], columns, rows);
		};
		if (row.setting && this.edit) {
			const edit = this.edit;
			const values = valueRows(th, row.setting, columns, edit);
			if (edit.input) {
				const value = edit.input.getValue();
				const prefix = "› Custom  [ ", suffix = ` ]${value.endsWith(edit.unit) ? "" : edit.unit}`;
				const size = Math.max(3, Math.min(10, visibleWidth(value) + 1));
				values[edit.index] = th.style(prefix + (edit.input.render(size)[0] ?? "") + suffix, { bg: "selectedBg" });
			}
			const errorLines = edit.error ? wrapTextWithAnsi(th.fg("error", `  ${edit.error}`), columns) : [];
			const withDetail = [title, ...detailLines, "", ...values, ...errorLines];
			const noDetail = [title, ...values, ...errorLines];
			const selected = values.slice(edit.index, edit.index + 1).concat(errorLines);
			return layout(withDetail, bottom)
				?? layout(noDetail, bottom)
				?? layout(noDetail, [])
				?? layout([title, ...selected], [])
				?? compactPicker(selected.slice(0, rows), columns, rows);
		}
		if (row.open && this.resetArmed) {
			const warning = wrapTextWithAnsi(th.fg("warning", RESET_CONFIRM), columns);
			const withDetail = [title, ...detailLines, "", ...warning];
			const noDetail = [title, ...warning];
			return layout(withDetail, bottom)
				?? layout(noDetail, bottom)
				?? layout(noDetail, [])
				?? layout(warning, [])
				?? compactPicker(warning.slice(0, rows), columns, rows);
		}
		const lines = [title, ...detailLines, ""];
		if (row.setting) lines.push(...valueRows(th, row.setting, columns, this.edit));
		if (rows - lines.length - bottom.length >= 1) return bottomAligned(lines, bottom, columns, rows);
		if (lines.length + bottom.length <= rows) return compactPicker([...lines, ...bottom], columns, rows);
		return compactPicker([...lines.slice(0, Math.max(0, rows - bottom.length)), ...bottom.slice(0, rows)], columns, rows);
	}
	render(width: number): readonly string[] {
		const th = this.theme;
		const { height, tiny, inner, bodyHeight } = pickerGeometry(width, this.tui.terminal.rows);
		const row = this.matches[this.selected];
		const title = "Ask settings";
		if (tiny) {
			if (this.edit) return compactPicker(this.details(th, row, width, height), width, height);
			const base = [this.searchLine(th, width), row?.label ?? "No matching settings", title];
			if (row?.open && this.resetArmed) {
				const warning = wrapTextWithAnsi(th.fg("warning", RESET_CONFIRM), width);
				const lines = height >= base.length + warning.length ? [...base, ...warning] : [...warning, ...base];
				return compactPicker(lines, width, height);
			}
			return compactPicker(base, width, height);
		}
		const list = (columns: number, rows: number) => {
			const entries: (string | number)[] = [];
			this.matches.forEach((item, index) => {
				if (item.section !== this.matches[index - 1]?.section) entries.push(item.section);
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
		const body = pickerBody(th, width, inner, bodyHeight - 1, list, (columns, rows) => this.details(th, row, columns, rows), 0.41);
		return framedPicker(th, width, title, [this.searchLine(th, inner), ...body], ["", settingsHints(th, inner, move, confirm, back, open, close), ""]);
	}

	private applyConfig(next: AskConfig, preview: boolean, overwriteInvalid = false): boolean {
		if (preview) {
			this.config = next;
			return true;
		}
		const saveId = ++this.saveId;
		this.error = undefined;
		this.config = next;
		this.controls = selectionKeys(settingsKeys(this.config));
		void this.onSave(next, overwriteInvalid)
			.then(saved => {
				if (saveId !== this.saveId) return;
				this.savedConfig = saved;
				this.config = saved;
				this.notice = undefined;
				this.error = undefined;
				this.controls = selectionKeys(settingsKeys(this.config));
				if (!this.closed) this.tui.requestRender();
			})
			.catch((error: unknown) => {
				if (saveId !== this.saveId) return;
				this.config = this.savedConfig;
				this.error = error instanceof Error ? error.message : String(error);
				this.controls = selectionKeys(settingsKeys(this.config));
				if (!this.closed) this.tui.requestRender();
			});
		return true;
	}

	private requestReset(): void {
		if (!this.resetArmed) {
			this.resetArmed = true;
			this.tui.requestRender();
			return;
		}
		this.resetArmed = false;
		this.applyConfig(normalizeAskConfig(DEFAULT_ASK_CONFIG), false, true);
	}
}
