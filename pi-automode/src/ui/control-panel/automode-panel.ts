// Automode settings panel, built from the build-ui-panels control-panel template.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Input, isKeyRelease, isKeyRepeat, matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import { compactPicker, fit, framedPicker, pickerBody, pickerGeometry, pickerRule, sectionRow, viewport } from "./frame.js";
import { aligned, cycle, focusRow, hint, moveAction, panelAction, selectionKeys, settingsHints, valueRows, valueSetting, type PanelKeys, type ValueEdit, type ValueSetting } from "./panel.js";
import { displayTuningValue, parseTuningValue, TUNING_FIELDS, tuningError, type Field } from "../../settings-editor.js";
import type { AutomodeSettings } from "../../types.js";
import { DEFAULT_SETTINGS } from "../../types.js";
import { escapeOneLine } from "../../runtime/escape.js";

export type TuningKey = Field["key"];

export interface AutomodePanelHost {
	settings: () => AutomodeSettings | undefined;
	epoch: () => number;
	status: () => {
		state: "off" | "on" | "halted";
		haltReason: string | null;
		error: string | null;
		pendingManaged: number;
		pendingApproval: number;
		shellCustomized: boolean;
	};
	toggle: () => void | Promise<void>;
	rules: () => void | Promise<void>;
	logs: () => void | Promise<void>;
	models: () => void | Promise<void>;
	reverify: () => void | Promise<void>;
	saveTuning: (key: TuningKey, value: number, epoch: number) => boolean | Promise<boolean>;
	resetTuning: (epoch: number) => boolean | Promise<boolean>;
}

type Row = {
	section?: string;
	label: string;
	detail: string;
	aliases?: string;
	setting?: ValueSetting;
	open?: () => void;
	page?: boolean;
};

const PRESETS: Record<TuningKey, readonly number[]> = {
	approvalTimeoutMs: [30_000, 60_000, 300_000],
	reviewSafeThreshold: [0.9, 0.95, 0.99],
	reviewConfidenceThreshold: [0.5, 0.67, 0.8, 0.9],
	reviewTimeoutMs: [1_000, 2_000, 5_000, 10_000],
	reviewMaxRequests: [25, 100, 500],
	logRetentionDays: [7, 30, 90],
	logMaxEntries: [100, 500, 1_000, 5_000],
};

const TITLE = "Automode settings";

export class AutomodePanel implements Component {
	private search = new Input({ prompt: "" });
	private selected = 0;
	private focusedPanel = false;
	private closed = false;
	private edit?: ValueEdit | undefined;
	private pending?: Promise<unknown> | undefined;
	private epoch: number;
	private matches: Row[];
	private rows: Row[];
	private controls: ReturnType<typeof selectionKeys>;
	private keys: PanelKeys;
	private spaceOnlyConfirm: boolean;
	private tui: Pick<TUI, "terminal" | "requestRender">;
	private theme: () => Theme;
	private host: AutomodePanelHost;
	private close: () => void;

	// Plain fields, not parameter properties: Pi loads extensions with type stripping only.
	constructor(host: AutomodePanelHost, tui: AutomodePanel["tui"], theme: () => Theme, keys: PanelKeys, close: () => void) {
		this.host = host; this.tui = tui; this.theme = theme; this.close = close;
		this.keys = keys;
		const confirmKeys = keys.getKeys("tui.select.confirm");
		this.spaceOnlyConfirm = confirmKeys.length > 0 && confirmKeys.every((key) => key === "space");
		this.controls = selectionKeys(keys);
		this.epoch = host.epoch();
		this.rows = this.matches = this.buildRows();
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

	private run(work: () => unknown): void {
		try { this.pending = Promise.resolve(work()).catch(() => undefined); }
		catch { this.pending = Promise.resolve(); }
	}

	private save(field: Field, value: number): boolean {
		try {
			const result = this.host.saveTuning(field.key, value, this.epoch);
			if (typeof result === "boolean") { if (result) this.pending = Promise.resolve(true); return result; }
			this.pending = result.catch(() => false);
			return true;
		} catch {
			return false;
		}
	}

	private tuningSetting(field: Field): ValueSetting {
		const options = PRESETS[field.key].map((value) => [value, `${displayTuningValue(value, field.scale)}${field.unit}`] as const);
		return valueSetting(field.label, field.help, options,
			() => this.host.settings()?.[field.key] ?? DEFAULT_SETTINGS[field.key],
			(value, preview) => preview || this.save(field, value),
			{
				parse: (input) => { const value = parseTuningValue(field, input); return value === undefined ? undefined : { value }; },
				format: (value) => displayTuningValue(value, field.scale),
				unit: field.unit,
				initial: displayTuningValue(DEFAULT_SETTINGS[field.key], field.scale),
				error: tuningError(field),
			});
	}

	private buildRows(): Row[] {
		const current = this.host.settings();
		const status = this.host.status();
		const enabled = current?.enabled === true;
		const pending = [
			status.pendingManaged ? `${status.pendingManaged} managed` : "",
			status.pendingApproval ? `${status.pendingApproval} awaiting approval` : "",
		].filter(Boolean).join(", ");
		const toggleDetail = `Automode is ${enabled ? "on" : "off"}.${pending ? ` ${pending}.` : ""}${
			status.shellCustomized ? " Shell customization detected: bash is blocked while on." : ""}${
			status.error && status.state !== "halted" ? ` Config error: ${escapeOneLine(status.error, 120)}.` : ""}`;
		const halt = status.haltReason ?? status.error ?? "configuration needs verification";
		return [
			...(status.state === "halted" ? [{
				label: "Re-verify configuration",
				detail: `Halted: ${escapeOneLine(halt, 160)}. Review the current automode.json on disk.`,
				aliases: "reverify halt recovery", page: true,
				open: () => this.run(() => this.host.reverify()),
			}] : []),
			{ label: enabled ? "Turn Off" : "Turn On", detail: toggleDetail,
				aliases: "enable disable toggle on off", open: () => this.run(() => this.host.toggle()) },
			{ label: "Rules", detail: "Add or change allowlist and blocklist rules.",
				aliases: "allowlist blocklist add edit delete", page: true, open: () => this.run(() => this.host.rules()) },
			{ label: "Logs", detail: "Show recorded decisions, newest first.",
				aliases: "decisions clear history", page: true, open: () => this.run(() => this.host.logs()) },
			{ label: "Decision Models", detail: "Choose an optional active safety review model.",
				aliases: "classifier model review consent disclosure", page: true, open: () => this.run(() => this.host.models()) },
			...TUNING_FIELDS.map((field): Row => ({
				section: "Tuning", label: field.label, detail: field.help, aliases: field.key, setting: this.tuningSetting(field),
			})),
			{ section: "Tuning", label: "Reset to defaults", detail: "Reset these seven tuning values to their defaults.",
				aliases: "restore tuning defaults", open: () => this.run(() => this.host.resetTuning(this.epoch)) },
		];
	}

	private matchesQuery(row: Row, query: string): boolean {
		return [row.label, row.detail, row.aliases].some(text => text?.toLowerCase().includes(query));
	}

	private refreshRows(): void {
		this.rows = this.buildRows();
		const query = this.search.getValue().trim().toLowerCase();
		this.matches = query ? this.rows.filter(row => this.matchesQuery(row, query)) : this.rows;
		if (this.selected >= this.matches.length) this.selected = Math.max(0, this.matches.length - 1);
		this.epoch = this.host.epoch();
	}

	private searchCursorAtEnd(): boolean {
		const value = this.search.getValue();
		if (value.length === 0) return true;
		const cursor = (this.search as unknown as { cursor?: number }).cursor;
		return cursor === undefined || cursor >= value.length;
	}

	/** One list of actions drives both input handling and the footer, so hints never lie. */
	private actions() {
		const row = this.matches[this.selected];
		const edit = this.edit;
		// Space belongs to the search box unless it is the only confirm key.
		const typed = (data: string) => matchesKey(data, "space") && !edit && !this.spaceOnlyConfirm;
		const cursorMidQuery = !edit && !this.searchCursorAtEnd();
		const cursorBlocksOpen = cursorMidQuery && this.controls.openLabel === "→";
		const move = moveAction(this.controls, 0, step => {
			if (edit) edit.move(step); else if (this.matches.length) this.selected = cycle(this.selected, step, this.matches.length);
		}, edit ? "Choose" : "Move");
		const activate = () => { if (row?.open) row.open(); else this.edit = row?.setting?.edit(); };
		const confirm = panelAction(this.controls.confirm, edit ? "Save" : row?.open ? "Open" : "Change", 1,
			data => this.controls.confirms(data) && !typed(data), () => { if (!edit) activate(); else if (edit.save()) this.edit = undefined; });
		const back = panelAction(this.controls.backLabel, "Back", 2, this.controls.back, () => { edit?.restore(); this.edit = undefined; });
		const open = panelAction(this.controls.openLabel, row?.open ? "Open" : "Edit", 3,
			data => this.controls.open(data) && !typed(data) && !(cursorBlocksOpen && this.keys.matches(data, "tui.editor.cursorRight")), activate);
		const close = panelAction(this.controls.cancel, "Close", 4, this.controls.matchesCancel, () => { if (edit) back.run(""); else this.dispose(); });
		return {
			move: hint(move, edit ? true : this.matches.length > 1), confirm: hint(confirm, !!row),
			back: hint(back, !!edit && !edit.input), open: hint(open, !edit && !cursorBlocksOpen && !!(row?.page || row?.setting)), close,
		};
	}

	async handleInput(data: string): Promise<void> {
		if (this.closed || isKeyRelease(data)) return;
		if (matchesKey(data, "ctrl+c")) { this.dispose(); return; }
		const { move, confirm, back, open, close } = this.actions();
		// Close first, then movement: a remapped cancel or nav key must never save or open.
		const action = [hint(close), move, confirm, back, open].find(({ action, active }) => active && action.matches(data))?.action;
		if (action) {
			if (!isKeyRepeat(data) || action.repeatable) action.run(data);
			const pending = this.pending;
			if (pending) {
				this.pending = undefined;
				if (!this.edit) this.refreshRows();
				await pending;
				if (this.closed) return;
				if (!this.edit) this.refreshRows();
			}
		} else if (this.edit?.input) this.edit.input.handleInput(data);
		else if (!this.edit) {
			const before = this.search.getValue();
			this.search.handleInput(data);
			const query = this.search.getValue().trim().toLowerCase();
			if (before !== this.search.getValue()) {
				this.matches = this.rows.filter(row => this.matchesQuery(row, query));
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

	/** Right pane: accent title, wrapped detail, then options for a value row. */
	private details(th: Theme, row: Row | undefined, columns: number, rows: number): string[] {
		if (!row) return compactPicker(["Try another search."], columns, rows);
		const title = th.style(row.label, { fg: "accent", bold: true });
		const help = wrapTextWithAnsi(row.detail, columns);
		if (!row.setting) return compactPicker([title, ...help, ""], columns, rows);
		const edit = this.edit;
		const values = valueRows(th, row.setting, columns, edit);
		let errorLines: string[] = [];
		if (edit?.input) {
			const value = edit.input.getValue();
			const prefix = "› Custom  [ ", suffix = ` ]${value.endsWith(edit.unit) ? "" : edit.unit}`;
			const size = Math.max(3, Math.min(10, visibleWidth(value) + 1));
			values[edit.index] = th.style(prefix + (edit.input.render(size)[0] ?? "") + suffix, { bg: "selectedBg" });
			if (edit.error) {
				errorLines = wrapTextWithAnsi(edit.error, Math.max(1, columns - 2))
					.map(line => th.fg("error", `  ${line}`));
				values.splice(edit.index + 1, 0, ...errorLines);
			}
		}
		const full = [title, ...help, "", ...values];
		if (full.length <= rows) return compactPicker(full, columns, rows);
		const noBlank = [title, ...help, ...values];
		if (noBlank.length <= rows) return compactPicker(noBlank, columns, rows);
		const noHelp = [title, ...values];
		if (noHelp.length <= rows) return compactPicker(noHelp, columns, rows);
		const block = errorLines.length + 1;
		const caption = rows > block ? [title] : [];
		const slots = Math.max(1, rows - caption.length);
		const active = edit?.index ?? row.setting.current();
		const maxStart = Math.max(0, values.length - slots);
		const start = slots >= block
			? Math.max(0, Math.min(maxStart, active - slots + block))
			: Math.max(0, Math.min(maxStart, active));
		return compactPicker([...caption, ...values.slice(start)], columns, rows);
	}

	render(width: number): readonly string[] {
		const th = this.theme();
		const { height, tiny, inner, bodyHeight } = pickerGeometry(width, this.tui.terminal.rows);
		const row = this.matches[this.selected];
		if (tiny) return compactPicker(this.edit ? this.details(th, row, width, height)
			: [this.searchLine(th, width), row?.label ?? "No matching settings", TITLE], width, height);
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
				if (typeof entry === "string") return sectionRow(th, entry);
				if (entry === undefined) return th.fg("muted", "No matching settings");
				const item = this.matches[entry]!;
				const label = item.page ? th.bold(item.label) : item.label;
				const mark = item.page ? th.style("›", { fg: "accent", bold: true }) : "";
				return focusRow(th, aligned(label, mark, columns - 2, 1, visibleWidth(mark)), entry === this.selected, !this.edit, columns);
			}, true);
		};
		const { move, confirm, back, open, close } = this.actions();
		const body = pickerBody(th, width, inner, bodyHeight - 1, list, (columns, rows) => this.details(th, row, columns, rows), 0.4);
		return framedPicker(th, width, TITLE, [this.searchLine(th, inner), ...body], ["", settingsHints(th, inner, move, confirm, back, open, close), ""]);
	}
}
