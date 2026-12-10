import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { SUBMIT_CHOICES } from "../constants/text.ts";
import { UI_DIMENSIONS, UI_TEXT } from "../constants/ui.ts";
import { isCustomOnlyAnswer } from "../state/answers.ts";
import { shouldRenderAnswersIndividually, toReviewAnswer } from "../state/result.ts";
import type { AskQuestion, AskState } from "../types.ts";
import {
	mergeColumns,
	pushSavedNote,
	pushWrappedText,
	renderEditorBlock,
} from "./render-helpers.ts";
import type { QuestionRenderContext, Theme } from "./render-types.ts";

const ACTION_COLUMN_WIDTH = Math.max(
	...SUBMIT_CHOICES.map((choice, index) => visibleWidth(`❯ ${index + 1}. ${choice}`))
);

export function renderSubmitScreen(
	lines: string[],
	state: AskState,
	theme: Theme,
	width: number,
	reviewShortcutHint?: string,
	editor?: QuestionRenderContext["editor"]
) {
	const rightWidth = width - ACTION_COLUMN_WIDTH - 2;
	const wide = width >= UI_DIMENSIONS.submitWideMinWidth &&
		rightWidth >= UI_DIMENSIONS.submitMinReviewWidth;
	const review = renderSubmitReviewLines(state, theme, wide ? Math.max(1, rightWidth) : width);
	const actions = renderSubmitActions(state, theme, wide ? ACTION_COLUMN_WIDTH : width);
	if (wide) {
		lines.push(...mergeColumns(actions, review, ACTION_COLUMN_WIDTH, width));
	} else {
		lines.push(...review, "", ...actions);
	}
	if (reviewShortcutHint) {
		lines.push("");
		pushWrappedText(lines, reviewShortcutHint, width, theme, "dim", " ", " ");
	}
	appendCommentEditor(lines, state, editor, theme, width);
}

/** The reason for cancelling, typed under the review while it is open. */
function appendCommentEditor(
	lines: string[],
	state: AskState,
	editor: QuestionRenderContext["editor"] | undefined,
	theme: Theme,
	width: number
) {
	if (!editor || state.view.kind !== "comment") {
		return;
	}
	lines.push("");
	pushWrappedText(lines, UI_TEXT.commentTitle, width, theme, "warning", " ", " ");
	renderEditorBlock({
		lines,
		editorLines: editor.render(
			Math.max(UI_DIMENSIONS.editorMinWidth, width - UI_DIMENSIONS.editorContentPadding)
		),
		width,
		theme,
		indent: " ",
		availableWidth: width - 1,
		placeholder: UI_TEXT.editorPlaceholderComment,
		isEmpty: editor.getText().length === 0,
	});
}

function renderSubmitReviewLines(state: AskState, theme: Theme, width: number): string[] {
	const lines: string[] = [];
	pushWrappedText(lines, UI_TEXT.reviewTitle, width, theme, "accent", " ", " ");
	lines.push("");

	for (const [index, question] of state.questions.entries()) {
		if (index > 0) lines.push("");
		renderReviewQuestion(lines, question, state, theme, width);
	}
	return lines;
}

function renderReviewQuestion(
	lines: string[],
	question: AskQuestion,
	state: AskState,
	theme: Theme,
	width: number
) {
	pushWrappedText(lines, question.label, width, theme, "text", " ", " ");
	if (state.skipped?.includes(question.id)) {
		lines.push(truncateToWidth(`   ${theme.fg("warning", UI_TEXT.skipped)}`, width));
		return;
	}
	const answer = toReviewAnswer(question, state.answers[question.id]);
	if (!answer) {
		lines.push(truncateToWidth(`   ${theme.fg("dim", UI_TEXT.unanswered)}`, width));
		return;
	}

	const noteStyle = { lines, width, theme, indent: "     " };
	if (answer.note) pushSavedNote({ ...noteStyle, note: answer.note });

	if (shouldRenderAnswersIndividually(answer)) {
		for (const [index, label] of answer.labels.entries()) {
			pushWrappedText(lines, `→ ${label}`, width, theme, "success", "   ", "     ");
			const note = answer.optionNotes?.[answer.values[index] ?? label];
			if (note) pushSavedNote({ ...noteStyle, note });
		}
	} else {
		const text = [answer.labels.join(", "), answer.customText?.trim()].filter(Boolean).join(", ");
		if (text) {
			pushWrappedText(
				lines, `→ ${text}`, width, theme, isCustomOnlyAnswer(answer) ? "text" : "success",
				"   ", "     "
			);
		}
	}

	for (const { label, note } of answer.extraOptionNotes ?? []) {
		pushSavedNote({ ...noteStyle, note, label });
	}
}

function renderSubmitActions(state: AskState, theme: Theme, width: number): string[] {
	const lines: string[] = [];
	for (const [index, label] of SUBMIT_CHOICES.entries()) {
		const selected = index === state.activeSubmitActionIndex;
		const prefix = selected ? "❯ " : "  ";
		pushWrappedText(lines, `${index + 1}. ${label}`, width, theme, selected ? "accent" : "text", prefix, prefix);
	}
	return lines;
}
