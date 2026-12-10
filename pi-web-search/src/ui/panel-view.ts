import { basename } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { accountState, accountValue, PROVIDER_AUTH, providerHelp, providerReady } from "./accounts.ts";
import { compactPicker, fit, framedPicker, pickerBody, pickerGeometry, pickerRule, sectionRow, viewport } from "./control-panel/frame.ts";
import { aligned, focusRow, groupedHints, type FooterHint } from "./control-panel/panel.ts";
import { CREDENTIAL_PROVIDER_IDS, type CredentialProviderId } from "../env.ts";
import { isAccount, type PanelRow, type WebSearchPanel } from "./panel.ts";
import { providerName } from "./provider-names.ts";
import { descriptions, labels, sections } from "./rows.ts";
import { settingsSummary } from "./summary.ts";
import { plainLine } from "./transcript.ts";

export type Message = { tone: "success" | "warning" | "error" | "dim" | "muted"; text: string };

const CURSOR_MARKER = "\x1b_pi:c\x07";
const gutter = "  ";
const skipped = "▲ Skipped until you add a key";

function optionPage(lines: string[], active: number, slots: number) {
	const start = Math.max(0, Math.min(active - Math.floor(slots / 2), lines.length - slots));
	return lines.slice(start, start + slots);
}

function errorText(error: NonNullable<WebSearchPanel["error"]>) {
	const issue = error.issue, fix = issue?.fix;
	return `✕ ${basename(error.configPath)}${issue?.line ? ` line ${issue.line}` : ""}: ${issue?.field && issue.summary.startsWith("unknown setting")
		? `unknown setting ${JSON.stringify(issue.field)}${fix ? ` — did you mean ${JSON.stringify(fix.to)}?` : ""}`
		: issue?.summary.replace(/ \(line \d+\)$/u, "") ?? "couldn't read settings"}`;
}

export function renderPanel(panel: WebSearchPanel, th: Theme, width: number, rows: number) {
	const { height, tiny, inner, bodyHeight } = pickerGeometry(width, rows);
	const { selected: selectedRow, settings, editor, error, right } = panel;
	const row = panel.row;
	const chip = (text: string) => th.style(` ${text} `, { fg: "accent", bg: "userMessageBg" });
	const field = (name: string, value: string) => `${th.fg("text", name)}  ${chip(`[ ${value} ]`)}`;
	const status = (tone: Message["tone"], text: string) => th.fg(tone, text);
	const accountValues = new Map<CredentialProviderId, string>(CREDENTIAL_PROVIDER_IDS.map((id) => [id, accountValue(id)]));
	const searchLine = (columns: number) => {
		const label = columns >= 9 ? "Search  " : "";
		const size = columns - label.length;
		const text = right || editor ? panel.search.getValue() : panel.search.render(size)[0] ?? "";
		return th.fg(right || editor ? "muted" : "accent", label) + th.style(fit(text, size), { bg: "userMessageBg" });
	};
	const options = error || editor ? [] : panel.options();
	const active = panel.selectedOption(options);
	const pending = panel.removing && isAccount(selectedRow) ? status("warning", `Press Enter or Space again to remove the ${providerName[selectedRow]} key`) : "";
	const message = panel.message ? status(panel.message.tone, plainLine(panel.message.text)) : "";
	const priority = pending || message || (error ? status("error", plainLine(errorText(error))) : "");

	const entries = options.map((opt) => {
		const auth = opt.provider && PROVIDER_AUTH[opt.provider];
		const connection = auth === "required" && opt.provider && isAccount(opt.provider) ? accountValues.get(opt.provider) : undefined;
		// A plain word in one right-hand column; problems keep their colour, normal states stay muted.
		const word = connection?.replace(/^[●○] /u, "");
		// Every connected source (saved key, shell key, gh auth) uses the same success colour.
		const hint = connection ? status(connection.startsWith("▲") ? "warning" : connection.startsWith("○") ? "dim" : "success", word!)
			: opt.hint ? status(opt.hint.tone, opt.hint.text) : "";
		return { opt, auth, hint };
	});
	const hintGap = "  ";
	const hintWidth = Math.max(0, ...entries.map(({ hint }) => visibleWidth(hint)));
	const optionLines = (columns: number, slots: number) => {
		let group: string | undefined;
		let actions = false;
		let activeIndex = 0;
		const lines: string[] = [];
		// While choosing, the saved option keeps a dim `saved` tag in the same column.
		const tailWidth = Math.max(5, hintWidth + (hintWidth ? 8 : 0));
		for (const { opt, auth, hint } of entries) {
			if (auth && auth !== group) {
				lines.push(sectionRow(th, auth === "keyless" ? "Keyless" : "Needs a key"));
				group = auth;
			} else if (!auth && !actions && (opt.action || group)) {
				lines.push(sectionRow(th, "Actions"));
				actions = true;
				group = undefined;
			}
			if (opt === active) activeIndex = lines.length;
			const label = plainLine(opt.label);
			// The status sits right-aligned at the pane edge, so every row lines up.
			const saved = right && opt.current && opt !== active ? th.fg("dim", "saved") : "";
			// Right-aligned, with `saved` before the status so the status word never moves.
			const joined = [saved, hint].filter(Boolean).join(th.fg("dim", " · "));
			const tail = joined && " ".repeat(Math.max(0, tailWidth - visibleWidth(joined))) + joined;
			const text = tail ? aligned(label, tail, columns - 4, hintGap.length, tailWidth) : label;
			if (right) lines.push(focusRow(th, text, opt === active, true, columns));
			else {
				const on = opt.current || opt.checked;
				const mark = opt.action ? " " : on ? "●" : "○";
				const tone = opt.action ? "text" : on ? "accent" : "dim";
				lines.push(fit(`${gutter}${th.fg(tone, mark)} ${text}`, columns));
			}
		}
		return optionPage(lines, activeIndex, slots);
	};
	const accountLines = (columns: number) => {
		if (!row || !isAccount(row)) return [];
		const acct = accountState(row);
		if (panel.checkingKey) return [status("dim", "◌ Checking…")];
		if (editor?.kind === "key") {
			const bullets = "•".repeat(Math.min(editor.value.length, Math.max(0, columns - 9)));
			return [`Key  ${chip(bullets + (panel.focused ? CURSOR_MARKER : "") + th.fg("accent", "▏"))}`, status("dim", "Paste a key. Enter checks it and saves.")];
		}
		const managed = acct.stored === "managed" ? [status("dim", "Stored credential: Managed by Pi")] : [];
		if (acct.source === "env") return [status("success", "● Connected"), field("Key", acct.variable ?? "Environment"), status("muted", "Read-only · set in your shell."), ...managed];
		if (acct.source === "auth") return [status("success", "● Connected"), field("Key", "saved · auth.json"), ...managed];
		if (acct.stored === "managed") return [status("muted", "Read-only · Managed by Pi"), ...managed];
		if (acct.stored === "broken") return [status("warning", "Broken credential — edit it in Pi’s auth settings."), ...managed];
		if (acct.source === "gh") return [status("success", "● Connected"), field("Key", "gh auth"), ...managed];
		return [status("dim", "○ No key"), field("Key", "No key"), ...managed];
	};
	const ranking = () => [
		...(settings.offTopicFallback ? [status("dim", "Fast off-topic fallback requires vercel-ai-gateway/typesafe-ai/jev.")] : []),
		...(panel.login ? [status("warning", `▲ Run /login ${panel.login} to use this`)] : []),
		...(panel.pin && !panel.login ? panel.classifierAvailable === undefined ? [status("dim", "○ Classifier untested")]
			: panel.classifierAvailable === false ? [status("warning", "▲ Pinned classifier unavailable")]
				: settings.researchEnabled || settings.offTopicFallback ? [status("muted", "Ready")] : [] : []),
	];
	const notes = (columns: number) => {
		if (!row) return [];
		if (isAccount(row)) return accountLines(columns);
		if (row === "classifier") return panel.classifierLoading ? [status("dim", "◌ Checking…")] : ranking();
		const provider = active?.provider;
		// Ready is the normal state; only say something when the provider will be skipped.
		return provider && !providerReady(provider) ? [status("warning", skipped)] : [];
	};
	// Label and value on one line when they fit; otherwise the value wraps under its label.
	const statusRows = (columns: number) => {
		const summary = settingsSummary(settings);
		const width = Math.max(...summary.map(([label]) => label.length));
		return summary.flatMap(([label, text]) => {
		const line = `${th.fg("muted", label.padEnd(width))}  ${th.fg("text", text)}`;
		if (visibleWidth(line) <= columns) return [line];
		return [th.fg("muted", label), ...wrapTextWithAnsi(th.fg("text", text), Math.max(1, columns - 2)).map((part) => `  ${part}`)];
		});
	};
	const detailContent = (columns: number, slots: number) => {
		if (row === "status") {
			const info = wrapTextWithAnsi(th.fg("text", descriptions.status!), columns);
			const rows = statusRows(columns);
			const intro = info.length + 1 + rows.length <= slots ? [...info, ""] : [];
			const room = slots - intro.length;
			if (rows.length <= room) return [...intro, ...rows];
			// Too tall: → opens the pane and ↑↓ scroll, with markers for hidden lines.
			const visible = Math.max(1, room - 2);
			const top = Math.min(panel.statusScroll, rows.length - visible);
			panel.statusScroll = top;
			const above = top ? th.fg("dim", `↑ ${top} more`) : "";
			const below = rows.length - top - visible;
			return [...intro, above, ...rows.slice(top, top + visible), below ? th.fg("dim", `↓ ${below} more`) : ""];
		}
		const info = row ? descriptions[row] ?? (isAccount(row) ? providerHelp[row].description : undefined) : undefined;
		const link = row && isAccount(row) ? providerHelp[row].keyUrl : undefined;
		const description = [...(info && columns > 0 ? wrapTextWithAnsi(th.fg("text", info), columns) : []), ...(link ? [th.fg("dim", link)] : [])];
		const statusLines = notes(columns);
		if (row && isAccount(row)) {
			const intro = !editor && description.length + 1 + statusLines.length + Math.min(3, options.length) <= slots ? [...description, ""] : [];
			// Keep room for the Actions header and the selected action; status lines give way first.
			const reserve = options.length ? 2 : 0;
			const fixed = [...intro, ...statusLines.slice(0, Math.max(0, slots - intro.length - reserve))];
			return [...fixed, ...optionLines(columns, Math.max(0, slots - fixed.length))];
		}
		const minOptions = options.length ? Math.min(3, options.length) : 0;
		const intro = !editor && description.length + 1 + minOptions + statusLines.length <= slots ? [...description, ""] : [];
		const available = slots - intro.length;
		const keepNotes = statusLines.slice(0, Math.max(0, available - (options.length ? 1 : 0)));
		return [...intro, ...optionLines(columns, available - keepNotes.length), ...keepNotes];
	};
	const details = (columns: number, slots: number) => {
		if (error) {
			const issue = error.issue, fix = issue?.fix;
			const title = th.style(row ? labels[row] : "Settings", { fg: "accent", bold: true });
			return compactPicker([title, ...(fix ? [field("File has", `${JSON.stringify(fix.from)}: ${fix.preview}`), field("Fix", `${JSON.stringify(fix.to)}: ${fix.preview}`)] : []),
				...wrapTextWithAnsi(th.fg("dim", plainLine(error.configPath)), columns)], columns, slots);
		}
		if (!row) return compactPicker(["Try another search."], columns, slots);
		const title = th.style(labels[row], { fg: "accent", bold: true });
		if (slots <= 1) return compactPicker([title], columns, slots);
		return compactPicker([title, ...detailContent(columns, slots - 1)], columns, slots);
	};

	if (tiny) {
		const identity = `${!right && !error ? th.fg("accent", "›") + " " : gutter}${th.style(row ? labels[row] : "No matches", { bold: true })}`;
		if (!error && (right || editor || row === "status")) return compactPicker([...detailContent(width, Math.max(0, height - Number(!!priority))), ...(priority ? [priority] : [])], width, height);
		if (height === 1) return compactPicker([priority || identity], width, height);
		return compactPicker([searchLine(width), priority || identity, "Web search settings"], width, height);
	}

	const RULE = Symbol("rule");
	const listEntries: (string | number | typeof RULE)[] = [];
	panel.matches.forEach((id, index) => {
		const section = sections[id];
		if (section && section !== sections[panel.matches[index - 1] as PanelRow]) {
			if (id === "enabled" && index) listEntries.push(RULE); // The tool switch is its own group.
			listEntries.push(section);
		}
		listEntries.push(index);
	});
	const list = (columns: number, slots: number) => viewport(th, "", panel.matches.indexOf(selectedRow), panel.matches.length,
		panel.matches.length ? listEntries.indexOf(panel.matches.indexOf(selectedRow)) : 0, listEntries.length || 1, columns, slots, (index) => {
			const entry = listEntries[index];
			if (entry === RULE) return pickerRule(th, columns);
			if (typeof entry === "string") return sectionRow(th, entry);
			if (typeof entry !== "number") return th.fg("muted", "No matching settings");
			const id = panel.matches[entry]!;
			return focusRow(th, labels[id], id === selectedRow, !right && !editor, columns);
		}, true);
	const hints = (columns: number) => {
		const actions = panel.actions();
		// The first two groups keep the settings slots on every row; row-specific actions follow in a third group.
		// Pad the labels themselves: groupedHints drops labelWidth padding on wide rows, which would shift the slots.
		const pad = (hint: FooterHint, width: number): FooterHint => ({ ...hint, action: { ...hint.action, label: hint.action.label.padEnd(width) } });
		const groups = [
			[pad(actions.move, 6), pad(actions.confirm, 6)],
			[pad(actions.back, 4), pad(actions.open, 4)],
			actions.items,
		].filter((group) => group.length);
		// One gap size in every state, so the shared slots never move. groupedHints would pick a
		// wider gap when a row has no item actions.
		const chip = ({ action, active }: FooterHint) => th.style(` ${action.key} `, { fg: active ? "accent" : "dim", bg: "userMessageBg" });
		const labeled = (hint: FooterHint) => `${chip(hint)} ${th.fg(hint.active ? "muted" : "dim", hint.action.label)}`;
		const left = groups.map((group) => group.map(labeled).join(" ")).join(th.fg("border", " · "));
		const tail = labeled({ action: actions.close, active: true });
		const spare = columns - visibleWidth(left) - visibleWidth(tail);
		return spare >= 3 ? left + " ".repeat(spare) + tail : groupedHints(th, groups, actions.close, columns);
	};
	const body = pickerBody(th, width, inner, bodyHeight - 1, list, (columns, slots) => details(columns, slots), 0.4);
	const footer = ["", hints(inner), priority];
	return framedPicker(th, width, "Web search settings", [searchLine(inner), ...body], footer, right ? "borderAccent" : "border");
}
