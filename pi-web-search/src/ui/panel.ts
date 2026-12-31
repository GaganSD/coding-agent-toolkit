import { once } from "node:events";
import type { ChildProcess } from "node:child_process";
import { spawn } from "cross-spawn";
import { resolve, win32 } from "node:path";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, decodeKittyPrintable, isKeyRelease, isKeyRepeat, matchesKey, type Component, type Focusable, type TUI } from "@earendil-works/pi-tui";
import { apiKeyRevision, CREDENTIAL_PROVIDER_IDS, CredentialChangedError, credentialRevision, isLiteralApiKey, resolveCredential, removeApiKey, storeApiKey, type CredentialProviderId } from "../env.ts";
import { applyConfig, applyConfigFix, configureJudgment, DEFAULT_MAX_RESULTS, MAX_MAX_RESULTS, MIN_MAX_RESULTS, resolveSettings, saveSearchSetting } from "../providers/config.ts";
import { FileLockBusyError } from "../file-write.ts";
import { PROVIDER_KINDS, providerFamily, type ProviderFamily, type ProviderKind } from "../providers/types.ts";
import { accountState, checkApiKey, PROVIDER_AUTH, providerReady } from "./accounts.ts";
import { listSupportedClassifiers, type ListedClassifier } from "./classifiers.ts";
import { selectPinnedClassifier } from "../classifier/api.ts";
import { awaitWithSignal, withTimeout } from "../providers/http.ts";
import { PICKER_OVERLAY } from "./control-panel/frame.ts";

// Row actions add a third footer group, which needs ~92 columns (like pi-slate's /prompts).
const WIDE_OVERLAY = { ...PICKER_OVERLAY, overlayOptions: { ...PICKER_OVERLAY.overlayOptions, width: 96 } } as const;
import { cycle, hint, moveAction, panelAction, selectionKeys, type FooterHint, type PanelAction, type PanelKeys } from "./control-panel/panel.ts";
import { providerName } from "./provider-names.ts";
import { aliases, descriptions, labels } from "./rows.ts";
import { renderPanel, type Message } from "./panel-view.ts";

// The default (8) lives in the Custom field, so the presets are only the larger counts.
const RESULT_PRESETS = [10, 15, 20];

export const SEARCH_ROWS = ["web", "fallback", "code", "thorough", "results"] as const;
// The on/off switch for the whole tool sits last, apart from the search settings it would otherwise interrupt.
export const PANEL_ROWS = [...SEARCH_ROWS, ...CREDENTIAL_PROVIDER_IDS, "openai", "classifier", "enabled", "status"] as const;
export type PanelRow = (typeof PANEL_ROWS)[number];
export type PanelContext = Pick<ExtensionContext, "ui" | "modelRegistry" | "signal"> & { signal?: AbortSignal };
const providersFor = (family: ProviderFamily) => PROVIDER_KINDS.filter((id) => providerFamily(id) === family);
const choices = { web: providersFor("web"), code: providersFor("code") };
export const isAccount = (row: string): row is CredentialProviderId => CREDENTIAL_PROVIDER_IDS.some((id) => id === row);
const SAVED: Message = { tone: "success", text: "✓ Saved — applies to the next search" };

type Editor = { kind: "key"; value: string; revision: string | null; controller: AbortController; pending?: boolean }
	| { kind: "check"; controller: AbortController };

export type PanelOption = {
	id: string;
	label: string;
	provider?: ProviderKind;
	current?: boolean;
	/** Included in a fallback chain, without being the primary choice. */
	checked?: boolean;
	/** An action row, not a saved value. */
	action?: boolean;
	hint?: Message;
	run: () => void | Promise<void>;
};

export type PanelActions = {
	move: FooterHint;
	confirm: FooterHint;
	back: FooterHint;
	open: FooterHint;
	items: FooterHint[];
	close: PanelAction;
	ordered: PanelAction[];
};

export class WebSearchPanel implements Component, Focusable {
	selected: PanelRow;
	right = false;
	/** Highlighted Status line while the Status pane has focus. */
	statusScroll = 0;
	editor?: Editor;
	readonly search = new Input({ prompt: "" });
	matches: PanelRow[];
	private focusedPanel = false;
	private choice?: string;
	/** Text in the always-visible Results `Custom [ n ]` field. */
	private customResults?: string;
	private codeBackups = false;
	private removal?: { provider: CredentialProviderId; revision: string };
	private restoreEditor?: (cancel?: boolean) => void;
	private classifier?: { controller: AbortController; models?: ListedClassifier[]; load?: Promise<void> };
	private classifierCheck?: AbortController;
	private readonly lifetime = new AbortController();
	private checkedPin?: string;
	classifierAvailable?: boolean;
	message?: Message;
	busy = false;
	private closed = false;

	private current: Awaited<ReturnType<typeof resolveSettings>>;
	private tui: Pick<TUI, "terminal" | "requestRender" | "stop" | "start">;
	private theme: () => Theme;
	readonly keys: PanelKeys;
	private ctx: PanelContext;
	private done: () => void;
	private check: typeof checkApiKey;
	private controls: ReturnType<typeof selectionKeys>;

	constructor(
		current: Awaited<ReturnType<typeof resolveSettings>>,
		focus: PanelRow,
		tui: WebSearchPanel["tui"],
		theme: () => Theme,
		keys: PanelKeys,
		ctx: PanelContext,
		done: () => void,
		check = checkApiKey,
	) {
		this.current = current; this.tui = tui; this.theme = theme; this.keys = keys;
		this.ctx = ctx; this.done = done; this.check = check;
		this.controls = selectionKeys(keys);
		this.matches = [...PANEL_ROWS];
		this.selected = focus;
		this.focusIssue();
		this.syncClassifierOptions();
		this.refreshClassifier();
	}

	get focused(): boolean { return this.focusedPanel; }
	set focused(value: boolean) {
		this.focusedPanel = value;
		this.search.focused = value && !this.right && !this.editor;
	}
	invalidate(): void { this.search.invalidate(); }

	get error() { return "error" in this.current ? this.current.error : undefined; }
	get settings() { return "error" in this.current ? applyConfig(this.current.error.configPath, {}) : this.current; }
	get pin() {
		const { enabled, provider, model } = this.settings.classifier;
		return (enabled || this.settings.offTopicFallback) && provider && model ? `${provider}/${model}` : undefined;
	}
	ready(provider: ProviderKind) { return providerReady(provider, this.ctx.modelRegistry); }
	get login() {
		if (!this.pin) return;
		const provider = this.settings.classifier.provider;
		if (this.ctx.modelRegistry?.getProviderAuthStatus?.(provider)?.configured === false) return provider;
	}
	get classifierLoading() { return this.classifier !== undefined && this.classifier.models === undefined; }
	get editorCommand() { return process.env.VISUAL?.trim() || process.env.EDITOR?.trim(); }
	get removing() { return this.removal?.provider === this.selected; }
	get checkingKey() { return this.editor?.kind === "check" || this.editor?.kind === "key" && this.editor.pending; }
	get backupFamily() { return this.selected === "fallback" ? "web" : this.selected === "code" && this.codeBackups ? "code" : undefined; }
	get row(): PanelRow | undefined { return this.matches.includes(this.selected) ? this.selected : undefined; }

	private fallbackChoices(family: ProviderFamily) {
		const chain = this.settings[family];
		return [...new Set<ProviderKind>([...chain.fallback, ...choices[family]])].filter((id) => id !== chain.provider);
	}

	finish() {
		if (this.closed) return;
		this.closed = true;
		this.lifetime.abort();
		this.classifier?.controller.abort();
		this.restoreEditor?.(true);
		this.classifierCheck?.abort();
		this.closeEditor();
		this.done();
	}

	private closeEditor() {
		this.editor?.controller.abort();
		this.editor = undefined;
		this.removal = undefined;
		this.message = undefined;
	}

	private focusIssue() {
		const issue = this.error?.issue;
		const path = issue?.propertyPath;
		const field = path?.length === 1 ? issue?.fix?.to ?? path[0] : path?.[0];
		if (field === "enabled") this.selected = "enabled";
		else if (field === "maxResults") this.selected = "results";
		else if (field === "research") this.selected = "thorough";
		else if (field === "classifier") this.selected = "classifier";
		else if (field === "web" && (issue?.fix?.to ?? path?.[1]) === "fallback") this.selected = "fallback";
		else if (field === "web" || field === "code") this.selected = field;
	}

	private async save(write: () => Promise<unknown>, failure: string, message = SAVED) {
		this.busy = true;
		this.message = undefined;
		try {
			if (await write() !== false && !this.closed) this.message = message;
		} catch (error) {
			if (!this.closed) this.message = { tone: "error", text: `✕ ${error instanceof FileLockBusyError || error instanceof CredentialChangedError ? error.message : failure}` };
		} finally {
			if (!this.closed) {
				this.current = await resolveSettings();
				this.syncClassifierOptions();
				this.refreshClassifier();
			}
			this.busy = false;
		}
	}

	/** Enter submits a text field even when the host's selection confirm key is printable. */
	private inputSubmit(data: string) {
		const bound = this.keys.getKeys("tui.input.submit").filter(Boolean);
		return bound.length ? this.keys.matches(data, "tui.input.submit") : matchesKey(data, "enter");
	}

	/** Printable data belongs to a key editor, not to a remapped shortcut. */
	private isTextInput(data: string) {
		if (data.includes("\x1b[200~")) return true;
		const decoded = decodeKittyPrintable(data);
		if (decoded !== undefined) return /^[^\x00-\x1f\x7f]+$/u.test(decoded);
		if (data.includes("\x1b")) return /^\x1b\[27;[12];\d{2,3}~$/u.test(data);
		return /^[^\x00-\x1f\x7f]+$/u.test(data);
	}

	/** The Custom results field takes digits as soon as it is highlighted; no extra Enter. */
	private customInput(data: string) {
		const text = this.customResults ?? "";
		if (matchesKey(data, "backspace")) this.customResults = text.slice(0, -1);
		else if (/^\d$/u.test(data) && text.length < 2) this.customResults = text + data;
		this.message = undefined;
	}

	private keyInput(data: string, editor: Extract<Editor, { kind: "key" }>) {
		if (editor.pending) return;
		if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
			editor.value = (editor.value + data.slice(6, -6).trim()).slice(0, 4097);
		} else if (matchesKey(data, "backspace")) editor.value = editor.value.slice(0, -1);
		else if (matchesKey(data, "ctrl+u")) editor.value = "";
		else {
			const xterm = /^\x1b\[27;[12];(\d{2,3})~$/u.exec(data);
			const input = decodeKittyPrintable(data) ?? (xterm ? String.fromCharCode(Number(xterm[1])) : data);
			if (/^[\x20-\x7e]+$/u.test(input)) editor.value = (editor.value + input).slice(0, 4097);
		}
	}

	private async submitKey(id: CredentialProviderId, editor: Extract<Editor, { kind: "key" }>) {
		const key = editor.value.trim();
		if (!isLiteralApiKey(key)) {
			this.message = { tone: "error", text: "✕ Paste a literal API key, not a command or environment reference." };
			return;
		}
		editor.value = "";
		editor.pending = true;
		this.message = undefined;
		this.tui.requestRender();
		const status = await this.check(id, key, editor.controller.signal).catch(() => "offline" as const);
		if (this.editor !== editor || editor.controller.signal.aborted) return;
		editor.pending = false;
		if (status === "rejected") {
			this.message = { tone: "error", text: `✕ ${providerName[id]} rejected this key` };
			return;
		}
		this.editor = undefined;
		const state = accountState(id);
		if (!state.editable && state.source !== "env") {
			this.message = { tone: "warning", text: "▲ This credential is broken or managed by Pi." };
			return;
		}
		if (state.source === "env") {
			this.message = { tone: "warning", text: "▲ A shell key is set. Unset it to save a key." };
			return;
		}
		await this.save(() => storeApiKey(id, key, undefined, { expected: editor.revision, signal: this.lifetime.signal }), "Couldn't save the key. Check auth.json and permissions.",
			status === "offline" ? { tone: "warning", text: "▲ Saved, couldn't check — offline?" }
				: id === "parallel" ? { tone: "success", text: "✓ Parallel connected — higher limits on" } : { tone: "success", text: "✓ Saved and verified" });
	}

	/** The same selectable options drive the right pane and its input. */
	options(): PanelOption[] {
		const { selected: row, settings, editor } = this;
		const writeFailed = "Couldn't save. Check web-search.json and permissions.";
		if (editor?.kind === "key" || editor?.kind === "check") return [];
		const backup = this.backupFamily;
		if (backup || row === "web" || row === "code") {
			const family = backup ?? (row === "code" ? "code" : "web");
			const chain = settings[family];
			const ids = backup ? this.fallbackChoices(family) : choices[family];
			const options: PanelOption[] = (["keyless", "required"] as const).flatMap((auth) => ids.filter((id) => PROVIDER_AUTH[id] === auth).map((id) => {
				const index = chain.fallback.indexOf(id);
				return { id, provider: id, label: backup ? `${index < 0 ? "–" : index + 1}  ${providerName[id]}` : providerName[id],
					current: !backup && chain.provider === id,
					checked: backup ? index >= 0 : undefined,
					run: () => backup ? this.changeFallback(backup, id, 0)
						: chain.provider !== id ? this.save(() => saveSearchSetting({ kind: "promote", family, provider: id }), writeFailed) : undefined };
			}));
			if (row === "code") options.push({ id: "backups", label: backup ? "Choose primary" : "Edit backups", action: true, run: () => {
				this.codeBackups = !backup;
				this.choice = undefined;
				this.message = undefined;
			} });
			return options;
		}
		// Signing in to ChatGPT happens in Pi’s /login, so its row only reports status.
		if (row === "status" || row === "openai") return [];
		if (row === "enabled" || row === "thorough") {
			const current = row === "enabled" ? settings.enabled : settings.researchEnabled;
			const field = row === "thorough" ? "research" : row;
			return [true, false].map((value) => ({
				id: String(value), label: value ? "On" : "Off", current: current === value,
				run: () => current !== value ? this.save(() => saveSearchSetting({ kind: "set", field, value }), writeFailed) : undefined,
			}));
		}
		if (row === "results") {
			const saveResults = (value: number) => settings.maxResults !== value
				? this.save(() => saveSearchSetting({ kind: "set", field: "maxResults", value }), writeFailed) : undefined;
			const presets = RESULT_PRESETS.map((value) => ({
				id: String(value), label: String(value),
				current: settings.maxResults === value, run: () => saveResults(value),
			}));
			const custom = !RESULT_PRESETS.includes(settings.maxResults);
			this.customResults ??= custom ? String(settings.maxResults) : String(DEFAULT_MAX_RESULTS);
			return [...presets, {
				id: "custom", label: `Custom  [ ${this.customResults.padEnd(2)} ]`, current: custom,
				run: () => {
					const value = Number(this.customResults);
					if (!/^\d+$/u.test(this.customResults ?? "") || value < MIN_MAX_RESULTS || value > MAX_MAX_RESULTS) {
						this.message = { tone: "error", text: `✕ Enter a number from ${MIN_MAX_RESULTS} to ${MAX_MAX_RESULTS}.` };
						return;
					}
					return saveResults(value);
				},
			}];
		}
		if (isAccount(row)) {
			const state = accountState(row);
			if (!state.editable) return [];
			return [{ id: "key", label: state.stored === "literal" ? "Replace key" : "Add key", action: true, run: () => {
				this.editor = { kind: "key", value: "", revision: credentialRevision(row), controller: new AbortController() };
				this.message = undefined;
			} }, ...(state.stored === "literal" || this.removing ? [{ id: "remove", label: this.removing ? "Confirm removal" : "Remove key", action: true, run: () => this.removeKey(row) }] : []),
			...(state.source === "auth" ? [{ id: "check", label: "Check key", action: true, run: () => this.checkSavedKey(row) }] : [])];
		}
		const models = this.classifier?.models;
		if (!models) return [];
		const options: PanelOption[] = [{ id: "none", label: "None", current: !this.pin, run: () => this.save(() => configureJudgment("off"), writeFailed) },
			...models.map((model) => {
				const id = `${model.provider}/${model.id}`;
				const hint: Message | undefined = model.available === false ? { tone: "warning", text: "▲ unavailable" }
					: model.available === undefined ? { tone: "dim", text: "untested" } : undefined;
				return { id, label: id, current: this.pin === id, hint, run: () => this.save(() => configureJudgment(model), writeFailed) };
			})];
		if (!settings.researchEnabled && settings.classifier.enabled && this.pin) options.push({
			id: "multi-source", label: "▲ Turn on Multi-source to use it", action: true, run: () => {
				this.jumpTo("thorough");
				this.choice = "true";
			},
		});
		return options;
	}

	selectedOption(options: PanelOption[]) {
		return options.find((option) => option.id === this.choice) ?? options.find((option) => option.current) ?? options[0];
	}

	private leaveRight() {
		this.closeEditor();
		this.right = false;
		this.statusScroll = 0;
		// An unsaved Custom draft must not look saved once the pane closes.
		this.customResults = undefined;
	}

	/** Follow a link to another setting; clear the search so the destination is always listed. */
	private jumpTo(row: PanelRow) {
		this.leaveRight();
		if (this.search.getValue()) { this.search.setValue(""); this.filterRows(); }
		this.selectRow(row);
		this.right = true;
	}

	private selectRow(row: PanelRow) {
		this.closeEditor();
		this.selected = row;
		this.choice = undefined;
		this.customResults = undefined;
		this.codeBackups = false;
		this.syncClassifierOptions();
	}

	private filterRows() {
		const query = this.search.getValue().trim().toLowerCase();
		this.matches = PANEL_ROWS.filter((row) => [labels[row], descriptions[row], aliases[row]]
			.some((text) => text?.toLowerCase().includes(query)));
		const next = this.matches[0];
		if (next && next !== this.selected) this.selectRow(next);
		else if (next) this.syncClassifierOptions();
	}

	private async removeKey(row: CredentialProviderId) {
		const pending = this.removal;
		this.removal = undefined;
		if (pending?.provider === row) {
			await this.save(async () => {
				if (!await removeApiKey(row, undefined, pending.revision, this.lifetime.signal)) throw new Error("The saved key changed.");
			}, "Couldn't remove the key. Check whether it changed or auth.json is writable.", { tone: "success", text: "✓ Removed" });
			return;
		}
		const revision = apiKeyRevision(row);
		if (revision) this.removal = { provider: row, revision };
		this.message = undefined;
	}

	private async checkSavedKey(id: CredentialProviderId) {
		const revision = apiKeyRevision(id);
		const credential = resolveCredential(id);
		if (!revision || credential?.source !== "auth") return;
		const editor: Editor = { kind: "check", controller: new AbortController() };
		this.editor = editor;
		this.message = undefined;
		this.tui.requestRender();
		const result = await this.check(id, credential.key, editor.controller.signal).catch(() => "offline" as const);
		if (this.editor !== editor || editor.controller.signal.aborted) return;
		this.editor = undefined;
		this.message = apiKeyRevision(id) !== revision || accountState(id).source !== "auth" ? { tone: "warning", text: "▲ The saved key changed. Check again." }
			: result === "accepted" ? { tone: "success", text: "✓ Key verified" }
			: result === "rejected" ? { tone: "error", text: `✕ ${providerName[id]} rejected this key` }
				: { tone: "warning", text: "▲ Couldn't check — offline?" };
	}

	/** One action table drives both input dispatch and the footer. */
	actions(): PanelActions {
		const row = this.row;
		const editor = this.editor;
		const editorKey = editor?.kind === "key";
		const editorCheck = editor?.kind === "check";
		const error = this.error;
		const options = error ? [] : this.options();
		const active = this.selectedOption(options);
		const visible = this.matches;
		const text = (data: string) => this.isTextInput(data);
		const c = this.controls;

		const close = panelAction(c.cancel, "Close", 4,
			(data) => c.matchesCancel(data) && (!editorKey || !text(data)), () => {
				if (editorKey || editorCheck) this.closeEditor();
				else if (this.right) this.leaveRight();
				else this.finish();
			});

		const move = moveAction(c, 0, (step) => {
			if (editorKey || editorCheck || error) return;
			if (this.right && row === "status") {
				this.statusScroll = Math.max(0, this.statusScroll + step);
				return;
			}
			if (this.right) {
				if (!options.length) return;
				this.removal = undefined;
				this.message = undefined;
				const index = active ? options.indexOf(active) : 0;
				this.choice = options[cycle(index, step, options.length)]!.id;
			} else {
				if (!visible.length) return;
				const index = row ? visible.indexOf(row) : 0;
				this.selectRow(visible[cycle(index, step, visible.length)]!);
			}
		}, this.right && row !== "status" ? "Choose" : "Move");

		const activate = () => {
			this.right = true;
			this.message = undefined;
			if (row === "classifier") return this.classifier?.load;
		};
		const open = panelAction(c.openLabel, "Edit", 3,
			(data) => !error && !this.right && !editor && !!row && c.open(data), activate);

		const runConfirm = () => {
			if (editorKey) return editor.pending ? undefined : this.submitKey(row as CredentialProviderId, editor);
			if (editorCheck) return;
			if (error) {
				const fix = error.issue?.fix;
				return fix ? this.save(() => applyConfigFix(error.configPath, fix), "Couldn't apply the fix. Check the file and permissions.") : undefined;
			}
			if (!this.right) return activate();
			if (!active) return;
			this.choice = active.id;
			return active.run();
		};
		const confirmLabel = error ? "Apply fix" : editorKey ? "Save" : this.right
			? active?.action && (active.id === "backups" || active.id === "multi-source") ? "Open" : "Save"
			: "Open";
		const confirm = panelAction(c.confirm, confirmLabel, 1,
			(data) => editorKey
				? (c.confirms(data) && !text(data)) || this.inputSubmit(data)
				: editorCheck ? false : c.confirms(data) || this.right && matchesKey(data, "space"),
			runConfirm);

		const back = panelAction(c.backLabel, "Back", 2,
			(data) => (c.back(data) || editorKey && c.matchesCancel(data)) && (!editorKey || !text(data)), () => {
				if (editorKey || editorCheck) this.closeEditor();
				else this.leaveRight();
			});

		const items: FooterHint[] = [];
		if (error) {
			items.push(hint(panelAction("o", "Open file", 5, (data) => letter(data, "o"),
				() => this.openFile(error.configPath, error.issue?.line))));
		} else if (!editor && !error) {
			if (this.backupFamily && active?.provider) {
				const family = this.backupFamily;
				const chain = this.settings[family];
				const fallback = [...new Set(chain.fallback.filter((id) => id !== chain.provider))];
				const index = fallback.indexOf(active.provider);
				const up = index > 0, down = index >= 0 && index < fallback.length - 1;
				if (up || down) items.push(hint(panelAction("Shift ↑↓", "Reorder", 5,
					(data) => up && matchesKey(data, "shift+up") || down && matchesKey(data, "shift+down"),
					(data) => this.changeFallback(family, active.provider!, matchesKey(data, "shift+up") ? -1 : 1), true), this.right));
			}
			const provider = active?.provider;
			if (provider && (isAccount(provider) || provider === "openai") && !this.ready(provider)) items.push(hint(panelAction("a", "Accounts", 6,
				(data) => letter(data, "a"), () => this.jumpTo(provider)), this.right));
		}

		const moveActive = !editor && !error && (this.right ? options.length > 1 || row === "status" : visible.length > 1);
		const confirmActive = error ? !!error.issue?.fix : editorKey ? !editor.pending : editorCheck ? false
			: this.right ? !!active : !!row && row !== "status";
		const backActive = !error && (!!editor || this.right);
		// Status opens only to scroll; it has nothing to save.
		const openActive = !error && !this.right && !editor && !!row;
		const moveHint = hint(move, moveActive), confirmHint = hint(confirm, confirmActive), backHint = hint(back, backActive), openHint = hint(open, openActive);
		return {
			move: moveHint, confirm: confirmHint, back: backHint,
			open: openHint, items, close,
			ordered: [hint(close), moveHint, confirmHint, backHint, openHint, ...items]
				.filter(({ active }) => active).map(({ action }) => action),
		};
	}

	async handleInput(data: string): Promise<void> {
		if (this.closed || isKeyRelease(data)) return;
		// Held keys repeat only inside the key editor; repeated commands stay blocked.
		const repeat = isKeyRepeat(data);
		if (repeat && this.editor?.kind !== "key") return;
		if (!repeat && matchesKey(data, "ctrl+c")) { this.finish(); return; }
		if (this.busy) return;
		const editor = this.editor;
		try {
			const actions = this.actions();
			const action = (editor?.kind === "key"
				? [hint(actions.close), actions.confirm, actions.back].filter(({ active }) => active).map(({ action }) => action)
				: actions.ordered).find((candidate) => candidate.matches(data));
			if (action) { if (!repeat || action.repeatable) await action.run(data); }
			else if (editor?.kind === "key") this.keyInput(data, editor);
			else if (this.right && this.row === "results" && (this.choice ?? (RESULT_PRESETS.includes(this.settings.maxResults) ? "" : "custom")) === "custom") this.customInput(data);
			else if (this.removing) this.removal = undefined;
			else if (!this.right && !this.error) {
				const before = this.search.getValue();
				this.search.handleInput(data);
				if (before !== this.search.getValue()) this.filterRows();
			}
		} catch {
			if (!editor || this.editor === editor) this.message = { tone: "error", text: "✕ Couldn't update search settings. Reopen /web-search and try again." };
		} finally {
			this.focused = this.focusedPanel;
			if (!this.closed) this.tui.requestRender();
		}
	}

	private refreshClassifier() {
		const pin = this.pin;
		if (this.closed || pin === this.checkedPin) return;
		this.checkedPin = pin;
		this.classifierAvailable = undefined;
		this.classifierCheck?.abort();
		const registry = this.ctx.modelRegistry;
		if (!pin || !registry) return;
		const { provider, model } = this.settings.classifier;
		const controller = new AbortController();
		this.classifierCheck = controller;
		const deadline = withTimeout(controller.signal, 3_000);
		void awaitWithSignal(selectPinnedClassifier(registry, provider, model, deadline.signal), deadline.signal)
			.then((found) => {
				if (controller.signal.aborted) return;
				this.classifierAvailable = !!found;
				this.tui.requestRender();
			}, () => {}).finally(deadline.dispose);
	}

	private syncClassifierOptions() {
		if (this.selected !== "classifier" || this.error) {
			this.classifier?.controller.abort();
			this.classifier = undefined;
			return;
		}
		if (this.classifier) return;
		const classifier: NonNullable<WebSearchPanel["classifier"]> = { controller: new AbortController() };
		this.classifier = classifier;
		classifier.load = listSupportedClassifiers(this.ctx.modelRegistry, classifier.controller.signal).catch((): ListedClassifier[] => []).then((models) => {
			if (classifier.controller.signal.aborted) return;
			if (this.pin && !models.some((model) => `${model.provider}/${model.id}` === this.pin)) {
				models.unshift({ provider: this.settings.classifier.provider, id: this.settings.classifier.model });
			}
			classifier.models = models.sort((a, b) => Number(b.available === true) - Number(a.available === true));
			this.tui.requestRender();
		});
	}

	private changeFallback(family: ProviderFamily, provider: ProviderKind, delta: -1 | 0 | 1) {
		const kind = this.settings[family].fallback.includes(provider) ? "remove" : "include";
		return this.save(() => saveSearchSetting(delta ? { kind: "reorder", family, provider, delta } : { kind, family, provider }),
			"Couldn't save. Check web-search.json and permissions.");
	}

	private async openFile(path: string, line?: number) {
		const invocation = editorInvocation(this.editorCommand, path, line);
		if (!invocation) {
			this.message = { tone: "error", text: "✕ Couldn't read EDITOR. Check the command and its quotes." };
			return;
		}
		this.busy = true;
		try {
			this.tui.stop();
			let child: ChildProcess | undefined;
			this.restoreEditor = (cancel) => {
				this.restoreEditor = undefined;
				try { if (cancel) child?.kill("SIGKILL"); }
				finally { this.tui.start(); this.tui.requestRender(true); }
			};
			try {
				const [command, ...args] = invocation;
				child = spawn(command, args, { stdio: "inherit" });
				const [code] = await once(child, "exit");
				if (code !== 0) throw new Error("Editor exited unsuccessfully.");
			} catch {
				if (!this.closed) this.message = { tone: "error", text: `✕ Couldn't open ${path}. Set EDITOR, then try again.` };
			} finally { this.restoreEditor?.(); }
			if (this.closed) return;
			this.current = await resolveSettings();
			this.focusIssue();
			this.syncClassifierOptions();
			this.refreshClassifier();
		} finally { this.busy = false; }
	}

	render(width: number): string[] { return renderPanel(this, this.theme(), width, this.tui.terminal.rows); }
}

/** Split a quoted editor command into arguments without invoking a shell. */
export function editorInvocation(configured: string | undefined, path: string, line?: number, platform = process.platform) {
	const windows = platform === "win32";
	const command = configured?.trim() || (windows ? "notepad.exe" : "vi");
	const pattern = /(?:[^\s"']+|"[^"]*"|'[^']*')+/gu;
	// Unmatched quotes are not silently accepted as separators.
	if (command.replace(pattern, "").trim()) return;
	const [executable, ...args] = [...command.matchAll(pattern)].map(([word]) =>
		word.replace(/"([^"]*)"|'([^']*)'/gu, (_, double, single) => double ?? single));
	if (!executable) return;
	const name = win32.basename(executable).replace(/\.exe$/iu, "");
	if (line && /^(?:vi|vim|nvim|nano|emacs|micro)$/iu.test(name)) args.push(`+${line}`);
	return [executable, ...args, windows ? win32.resolve(path) : resolve(path)];
}

const letter = (data: string, key: "a" | "o") => matchesKey(data, key) || matchesKey(data, `shift+${key}`);

export async function openWebSearchPanel(ctx: PanelContext, focus: PanelRow) {
	const resolved = await resolveSettings();
	if (ctx.signal?.aborted) return;
	let panel: WebSearchPanel | undefined;
	const close = () => panel?.finish();
	ctx.signal?.addEventListener("abort", close, { once: true });
	try {
		await ctx.ui.custom<void>((tui, _theme, keys, done) => {
			panel = new WebSearchPanel(resolved, focus, tui, () => ctx.ui.theme, keys, ctx, done);
			if (ctx.signal?.aborted) panel.finish();
			return panel;
		}, WIDE_OVERLAY);
	} finally { ctx.signal?.removeEventListener("abort", close); }
}
