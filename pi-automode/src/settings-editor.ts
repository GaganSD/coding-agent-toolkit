import type { SelectItem } from "@earendil-works/pi-tui";
import { SETTINGS_LIMITS } from "./settings.js";
import { DEFAULT_SETTINGS, type AutomodeSettings } from "./types.js";
import type { CommandUi } from "./ui.js";

export interface Field {
	key: "approvalTimeoutMs" | "reviewSafeThreshold" | "reviewConfidenceThreshold" | "reviewTimeoutMs" | "reviewMaxRequests" | "logRetentionDays" | "logMaxEntries";
	label: string;
	unit: string;
	scale: number;
	min: number;
	max: number;
	help: string;
}

export const TUNING_FIELDS: readonly Field[] = [
	{ key: "approvalTimeoutMs", label: "Approval wait", unit: "s", scale: 1000, ...SETTINGS_LIMITS.approvalTimeoutMs,
		help: "Time allowed for approval, including queue wait. An unanswered eligible action may run once if safe probability > 50% and the confidence guard passes; otherwise it is declined." },
	{ key: "reviewSafeThreshold", label: "Immediate safe threshold", unit: "%", scale: 0.01, min: 0.5, max: 1,
		help: "Minimum safe probability for immediate model approval, without asking. Lower values permit more automatic actions. Hard blocks and privacy restrictions remain final." },
	{ key: "reviewConfidenceThreshold", label: "Model confidence guard", unit: "%", scale: 0.01, min: 0.5, max: 1,
		help: "Minimum model confidence for immediate approval, timeout fallback, and reusable pattern proposals. Confidence is not a safety guarantee." },
	{ key: "reviewTimeoutMs", label: "Model review timeout", unit: "s", scale: 1000, ...SETTINGS_LIMITS.reviewTimeoutMs,
		help: "Maximum time for one decision-model review. Failed or timed-out reviews never grant permission." },
	{ key: "reviewMaxRequests", label: "Model requests per session", unit: "", scale: 1, ...SETTINGS_LIMITS.reviewMaxRequests,
		help: "Decision-model request budget per session. Always Allow proposals also consume requests. Exhausting the budget falls back to local approval." },
	{ key: "logRetentionDays", label: "Keep logs", unit: " days", scale: 1, ...SETTINGS_LIMITS.logRetentionDays,
		help: "Local decision-log retention. Older entries are removed when logs are read or appended." },
	{ key: "logMaxEntries", label: "Maximum log entries", unit: "", scale: 1, ...SETTINGS_LIMITS.logMaxEntries,
		help: "Keep the newest entries up to this limit. The internal byte ceiling still applies." },
];

export function displayTuningValue(value: number, scale: number): string {
	return String(Number((value / scale).toFixed(6)));
}

export function tuningRange(field: Field): string {
	return `${displayTuningValue(field.min, field.scale)}–${displayTuningValue(field.max, field.scale)}${field.unit}`;
}

export function tuningError(field: Field): string {
	return `Enter ${tuningRange(field)}${field.scale !== 0.01 ? "; whole persisted units only" : ""}.`;
}

/** Exact decimal input, converted to persisted units and checked before saving. */
export function parseTuningValue(field: Field, input: string): number | undefined {
	const text = input.trim();
	if (!/^\d+(?:\.\d+)?$/.test(text)) return undefined;
	const value = Number((Number(text) * field.scale).toFixed(6));
	if (!Number.isFinite(value) || value < field.min || value > field.max) return undefined;
	if (field.scale !== 0.01 && !Number.isInteger(value)) return undefined;
	return value;
}

export async function showSettingsMenu(ui: CommandUi, items: SelectItem[], note: string): Promise<string | undefined> {
	const choice = await ui.select(`Automode settings\n${note}\nChanges are saved only with Save changes.`, items.map((item) => item.label));
	return items.find((item) => item.label === choice)?.value;
}

/** Edits a local draft only through ui.select/ui.input (non-custom hosts). The command layer owns epoch checks and persistence. */
export async function editTuningSettings(
	ui: CommandUi,
	current: AutomodeSettings,
	pending: string,
): Promise<AutomodeSettings | undefined> {
	const draft = { ...current };
	for (;;) {
		const changed = TUNING_FIELDS.filter((field) => draft[field.key] !== current[field.key]).length;
		const items: SelectItem[] = [
			...TUNING_FIELDS.map((field) => ({ value: field.key,
				label: `${field.label.padEnd(29)} ${displayTuningValue(draft[field.key], field.scale)}${field.unit}${draft[field.key] !== current[field.key] ? " *" : ""}`,
				description: field.help })),
			{ value: "save", label: "Save changes", description: "Apply the displayed values. Model selection, disclosure consent, rules, and on/off state stay unchanged." },
			{ value: "reset", label: "Reset to defaults", description: "Reset these seven tuning values in the draft. Nothing is persisted until you choose Save changes." },
			{ value: "cancel", label: "Cancel", description: "Discard unsaved changes and return to Automode." },
		];
		const choice = await showSettingsMenu(ui, items, `${changed ? `${changed} unsaved change${changed === 1 ? "" : "s"}` : "No unsaved changes"} · ${pending}`);
		if (choice === undefined || choice === "cancel") return undefined;
		if (choice === "save") return draft;
		if (choice === "reset") {
			for (const field of TUNING_FIELDS) draft[field.key] = DEFAULT_SETTINGS[field.key];
			continue;
		}
		const field = TUNING_FIELDS.find((entry) => entry.key === choice);
		if (!field) continue;
		const range = tuningRange(field);
		const value = await ui.input(`${field.label}${field.unit ? ` (${field.unit.trim()})` : ""} · ${range}`,
			`Current: ${displayTuningValue(draft[field.key], field.scale)} · Default: ${displayTuningValue(DEFAULT_SETTINGS[field.key], field.scale)}`);
		if (value === undefined) continue;
		const parsed = parseTuningValue(field, value);
		if (parsed === undefined) {
			ui.notify(`Enter a number in ${range}${field.scale !== 0.01 ? " (whole persisted units)" : ""}. Nothing changed.`, "warning");
			continue;
		}
		draft[field.key] = parsed;
	}
}
