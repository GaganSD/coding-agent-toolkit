import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import type { AskConfig } from "../config/schema.ts";
import {
	type AskKeyBinding,
	getAskContextBindings,
	getGlobalBindings,
	matchesBinding,
	matchesDigitShortcut,
} from "../constants/keymaps.ts";
import { isSubmitTab } from "../state/selectors.ts";
import type { AskState } from "../types.ts";

export type AskInputCommand =
	| { kind: "moveTab"; delta: 1 | -1 }
	| { kind: "moveOption"; delta: 1 | -1 }
	| { kind: "toggleMulti" }
	| { kind: "openQuestionNote" }
	| { kind: "openOptionNote" }
	| { kind: "confirm" }
	| { kind: "cancel" }
	| { kind: "changeQuestionType" }
	| { kind: "skipQuestion" }
	| { kind: "cancelWithComment" }
	| { kind: "dismiss" }
	| { kind: "later" }
	| { kind: "showSettings" }
	| { kind: "numberShortcut"; digit: number }
	| { kind: "editMoveTab"; delta: 1 | -1 }
	| { kind: "editMoveOption"; delta: 1 | -1 }
	| { kind: "editClose" }
	| { kind: "editSubmit" }
	| { kind: "editPaste" }
	| { kind: "delegateToEditor" }
	| { kind: "ignore" };

export function getInputCommand(
	state: AskState,
	config: AskConfig,
	data: string,
	editingText = ""
): AskInputCommand {
	const global = getGlobalBindings(config);
	if (matchesBinding(data, global.dismiss)) {
		return { kind: "dismiss" };
	}
	if (matchesBinding(data, global.later)) {
		return { kind: "later" };
	}
	if (matchesBinding(data, global.settings) && editingText.length === 0) {
		return { kind: "showSettings" };
	}

	if (state.view.kind === "input") {
		const bindings = getAskContextBindings(config, "editor");
		return getEditorInputCommand(bindings, bindings.submit, data, editingText);
	}
	if (state.view.kind === "note" || state.view.kind === "comment") {
		const bindings = getAskContextBindings(config, "noteEditor");
		return getEditorInputCommand(bindings, bindings.save, data, editingText);
	}

	return getNavigationInputCommand(state, config, data);
}

function getEditorInputCommand(
	bindings: {
		close: AskKeyBinding;
		nextTabWhenEmpty: AskKeyBinding;
		previousTabWhenEmpty: AskKeyBinding;
		previousOptionWhenEmpty: AskKeyBinding;
		nextOptionWhenEmpty: AskKeyBinding;
	},
	submit: AskKeyBinding,
	data: string,
	editingText: string
): AskInputCommand {
	if (matchesBinding(data, submit)) {
		return matchesKey(data, "enter")
			? { kind: "delegateToEditor" }
			: { kind: "editSubmit" };
	}
	if (matchesBinding(data, bindings.close)) {
		return { kind: "editClose" };
	}
	if (editingText.length === 0) {
		if (matchesBinding(data, bindings.nextTabWhenEmpty)) {
			return { kind: "editMoveTab", delta: 1 };
		}
		if (matchesBinding(data, bindings.previousTabWhenEmpty)) {
			return { kind: "editMoveTab", delta: -1 };
		}
		if (matchesBinding(data, bindings.previousOptionWhenEmpty)) {
			return { kind: "editMoveOption", delta: -1 };
		}
		if (matchesBinding(data, bindings.nextOptionWhenEmpty)) {
			return { kind: "editMoveOption", delta: 1 };
		}
	}
	return getKeybindings().matches(data, "app.clipboard.pasteImage")
		? { kind: "editPaste" }
		: { kind: "delegateToEditor" };
}

function getNavigationInputCommand(
	state: AskState,
	config: AskConfig,
	data: string
): AskInputCommand {
	const bindings = getAskContextBindings(config, "main");
	if (matchesBinding(data, bindings.nextTab)) {
		return { kind: "moveTab", delta: 1 };
	}
	if (matchesBinding(data, bindings.previousTab)) {
		return { kind: "moveTab", delta: -1 };
	}
	if (matchesBinding(data, bindings.previousOption)) {
		return { kind: "moveOption", delta: -1 };
	}
	if (matchesBinding(data, bindings.nextOption)) {
		return { kind: "moveOption", delta: 1 };
	}
	if (matchesBinding(data, bindings.toggle)) {
		return { kind: "toggleMulti" };
	}
	if (matchesBinding(data, bindings.changeQuestionType)) {
		return { kind: "changeQuestionType" };
	}
	if (matchesBinding(data, bindings.confirm)) {
		return { kind: "confirm" };
	}
	if (matchesBinding(data, bindings.cancel)) {
		return { kind: "cancel" };
	}
	if (matchesBinding(data, bindings.questionNote)) {
		return { kind: "openQuestionNote" };
	}
	if (matchesBinding(data, bindings.optionNote)) {
		return { kind: "openOptionNote" };
	}

	// Plain keys, so only here: no text editor is open in this view.
	if (isSubmitTab(state)) {
		if (matchesBinding(data, bindings.cancelComment)) {
			return { kind: "cancelWithComment" };
		}
	} else if (matchesBinding(data, bindings.skip)) {
		return { kind: "skipQuestion" };
	}

	if (!isSubmitTab(state)) {
		return { kind: "ignore" };
	}
	const digit = matchesDigitShortcut(data);
	return digit === null
		? { kind: "ignore" }
		: { kind: "numberShortcut", digit };
}
