import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { AskConfig } from "./config/schema.ts";
import { askStrings } from "./i18n.ts";
import type { AskQuestion } from "./types.ts";

const execAsync = promisify(exec);
const DEFAULT_TITLE = "pi ask";
const EVENT = "question.waiting";
const MAX_MESSAGE_LENGTH = 120;
const MAX_TITLE_LENGTH = 80;
const COMMAND_TIMEOUT_MS = 5000;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, {
	granularity: "grapheme",
});

export interface AskNotificationPayload {
	event: typeof EVENT;
	message: string;
	title: string;
}

export function createQuestionWaitingNotification(
	question: Pick<AskQuestion, "label" | "prompt">,
	formTitle?: string
): AskNotificationPayload {
	const subject = question.label || question.prompt;
	const title = singleLine(formTitle ?? "") || DEFAULT_TITLE;
	return {
		event: EVENT,
		title: truncate(title, MAX_TITLE_LENGTH),
		message: truncate(
			askStrings().questionWaiting(singleLine(subject)),
			MAX_MESSAGE_LENGTH
		),
	};
}

/** Disabled notifications count as success; a failed channel does not stop later ones. */
export async function notifyQuestionWaiting(
	config: AskConfig,
	payload: AskNotificationPayload
): Promise<boolean> {
	if (!config.notifications.enabled) {
		return true;
	}
	let succeeded = true;
	for (const channel of config.notifications.channels) {
		try {
			switch (channel) {
				case "bell":
					process.stdout.write("\x07");
					break;
				case "osc9":
					process.stdout.write(`\x1b]9;${sanitizeOsc(payload.message)}\x07`);
					break;
				case "osc777":
					process.stdout.write(
						`\x1b]777;notify;${sanitizeOscField(payload.title)};${sanitizeOscField(payload.message)}\x07`
					);
					break;
				default:
					if (channel.type === "command") {
						await execAsync(channel.command, {
							env: {
								...process.env,
								ASK_NOTIFY_EVENT: payload.event,
								ASK_NOTIFY_MESSAGE: payload.message,
								ASK_NOTIFY_TITLE: payload.title,
							},
							timeout: COMMAND_TIMEOUT_MS,
						});
					}
			}
		} catch {
			succeeded = false;
		}
	}
	return succeeded;
}

function singleLine(value: string): string {
	return value.replace(/\s+/gu, " ").trim();
}

function truncate(value: string, maxLength: number): string {
	if (maxLength <= 0) {
		return "";
	}
	if (value.length <= maxLength) {
		return value;
	}
	// Count graphemes so an emoji or combining mark is never cut in half.
	const graphemes = Array.from(
		GRAPHEME_SEGMENTER.segment(value),
		(part) => part.segment
	);
	return graphemes.length <= maxLength
		? value
		: `${graphemes.slice(0, maxLength - 1).join("")}…`;
}

function sanitizeOsc(value: string): string {
	return [...singleLine(value)]
		.filter((character) => {
			const code = character.codePointAt(0) ?? 0;
			return code > 31 && code !== 127;
		})
		.join("");
}

function sanitizeOscField(value: string): string {
	return sanitizeOsc(value).replaceAll(";", ":");
}
