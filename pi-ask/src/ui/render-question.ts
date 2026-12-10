import {
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { UI_DIMENSIONS, UI_TEXT } from "../constants/ui.ts";
import { askStrings } from "../i18n.ts";
import { isOptionSelected } from "../state/answers.ts";
import {
	getAnswer,
	getOptionNote,
	getQuestionNote,
	isInputOpenForQuestion,
	isOptionNoteOpen,
	isQuestionNoteOpen,
} from "../state/selectors.ts";
import type { AskDisplayOption } from "../types.ts";
import {
	pushSavedNote,
	pushWrappedText,
	renderEditorBlock,
} from "./render-helpers.ts";
import type { QuestionRenderContext, Theme } from "./render-types.ts";

export function renderQuestionScreen(context: QuestionRenderContext) {
	const { lines, question, state, theme, width } = context;
	pushWrappedText(lines, question.prompt, width, theme, "text", " ", " ");
	if (state.skipped?.includes(question.id)) {
		pushWrappedText(lines, UI_TEXT.skippedQuestion, width, theme, "warning", " ", " ");
	}

	if (isQuestionNoteOpen(state, question.id)) {
		renderInlineEditor(context, " ", UI_TEXT.editorPlaceholderNote);
	} else {
		const note = getQuestionNote(state, question.id);
		if (note) pushSavedNote({ lines, note, width, theme, indent: " " });
	}
	lines.push("");

	for (const [index, option] of context.options.entries()) {
		renderOption(context, option, index);
	}
}

const OPTION_INDENT = "     ";

function renderOption(context: QuestionRenderContext, option: AskDisplayOption, index: number) {
	const { lines, question, state, theme, width } = context;
	const answer = getAnswer(state, question.id);
	const active = index === state.activeOptionIndex;
	const custom = option.isCustomOption;
	const freeform = option.isFreeformOnlyOption;
	const inputOpen = custom && active && isInputOpenForQuestion(state, question.id);
	const answered = custom
		? Boolean(answer?.customSelected && answer.customText?.trim())
		: isOptionSelected(answer, option.value);
	const pointer = freeform ? (inputOpen ? " " : "") : active ? "❯ " : "  ";
	const prefix = question.type === "multi" ? `[${answered ? "x" : " "}] ` : "";
	const fallback = context.fallbackMarked && !custom && question.fallback === option.value;
	const label = `${prefix}${option.label}${fallback ? ` ${askStrings().fallbackOptionMarker}` : ""}`;
	pushWrappedText(
		lines, label, width, theme, answered ? "success" : active ? "accent" : "text",
		pointer, " ".repeat(visibleWidth(pointer))
	);

	if (inputOpen) {
		if (freeform) lines.push("");
		renderInlineEditor(context, freeform ? " " : OPTION_INDENT, UI_TEXT.editorPlaceholderInput);
		return;
	}

	renderOptionSubtitle(lines, option.description, option.recommended === true, width, theme);
	if (custom) {
		if (answer?.customText) {
			if (freeform && !option.description) lines.push("");
			pushWrappedText(lines, answer.customText, width, theme, "muted", OPTION_INDENT, OPTION_INDENT);
		}
	} else if (isOptionNoteOpen(state, question.id, option.value)) {
		renderInlineEditor(context, OPTION_INDENT, UI_TEXT.editorPlaceholderNote);
	} else {
		const note = getOptionNote(state, question.id, option.value);
		if (note) pushSavedNote({ lines, note, width, theme, indent: OPTION_INDENT });
	}
}

function renderInlineEditor(context: QuestionRenderContext, indent: string, placeholder: string) {
	const { lines, editor, width, theme } = context;
	const padding = indent === " "
		? UI_DIMENSIONS.editorContentPadding
		: UI_DIMENSIONS.editorIndentedPadding;
	renderEditorBlock({
		lines,
		editorLines: editor.render(Math.max(UI_DIMENSIONS.editorMinWidth, width - padding)),
		width,
		theme,
		indent,
		availableWidth: width - visibleWidth(indent),
		placeholder,
		isEmpty: editor.getText().length === 0,
	});
}

function renderOptionSubtitle(
	lines: string[],
	description: string | undefined,
	recommended: boolean,
	width: number,
	theme: Theme
) {
	if (!recommended) {
		if (description) {
			pushWrappedText(
				lines,
				description,
				width,
				theme,
				"muted",
				"     ",
				"     "
			);
		}
		return;
	}

	const indent = "     ";
	const text =
		theme.fg("warning", UI_TEXT.recommendedMarker) +
		(description ? theme.fg("muted", ` | ${description}`) : "");
	for (const line of wrapTextWithAnsi(
		text,
		Math.max(1, width - visibleWidth(indent))
	)) {
		lines.push(truncateToWidth(`${indent}${line}`, width));
	}
}
