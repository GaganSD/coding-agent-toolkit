import assert from "node:assert/strict";
import test from "node:test";
import {
	ASK_ANSWER_MESSAGE_TYPE,
	ASK_JOURNAL_ENTRY_TYPE,
	type AskJournalEntry,
} from "../src/journal/entries.ts";
import { createAskJournal, toFormSnapshot } from "../src/journal/journal.ts";
import {
	type BranchEntryLike,
	getRecord,
	interruptedForms,
	pendingForms,
	reopenableForms,
	replayJournal,
	undeliveredOutcomes,
} from "../src/journal/replay.ts";
import { createInitialState } from "../src/state/create.ts";
import { toAskResult } from "../src/state/result.ts";
import { confirmCurrentSelection } from "../src/state/transitions.ts";
import type { AskResult, AskResultStatus } from "../src/types.ts";

const PARAMS = {
	title: "Storage",
	questions: [
		{
			id: "db",
			label: "DB",
			prompt: "Which database?",
			options: [
				{ value: "pg", label: "Postgres" },
				{ value: "sqlite", label: "SQLite" },
			],
		},
	],
};

/** A branch under construction plus a journal that appends to it. */
function branch(now?: () => number) {
	const entries: BranchEntryLike[] = [];
	let id = 0;
	const journal = createAskJournal(
		(entry: AskJournalEntry) =>
			entries.push({
				type: "custom",
				customType: ASK_JOURNAL_ENTRY_TYPE,
				data: structuredClone(entry),
			}),
		{ now: now ?? (() => 1000 + entries.length), newId: () => String(++id) }
	);
	const form = (mode: "foreground" | "background" = "foreground") =>
		journal.recordForm({
			mode,
			form: toFormSnapshot(createInitialState(PARAMS)),
			toolCallId: "call-1",
		});
	const message = (role: string) =>
		entries.push({ type: "message", message: { role } });
	return { entries, journal, form, message };
}

function result(status: AskResultStatus = "submitted"): AskResult {
	const state = confirmCurrentSelection(createInitialState(PARAMS));
	return toAskResult(state, status);
}

test("a changed answer survives replay without journaling cursor moves or unchanged drafts", () => {
	const b = branch();
	const requestId = b.form();
	const record = b.journal.draftRecorder(requestId);
	const initial = createInitialState(PARAMS);
	record(initial);
	record({ ...initial, activeTabIndex: 1 });
	assert.equal(b.entries.length, 1, "cursor moves are not journalled");

	const answered = confirmCurrentSelection(initial);
	record({ ...answered, completed: false });
	record({ ...answered, completed: false });
	assert.equal(b.entries.length, 2, "an unchanged draft is not rewritten");

	const draft = getRecord(replayJournal(b.entries), requestId)?.draft;
	assert.deepEqual(draft?.answers.db?.selected[0]?.value, "pg");
});

test("a foreground form the conversation moved past is not interrupted", () => {
	const b = branch();
	b.form();
	b.message("toolResult");
	assert.equal(interruptedForms(replayJournal(b.entries)).length, 1);

	b.message("user");
	assert.deepEqual(interruptedForms(replayJournal(b.entries)), []);
});

test("replay ignores foreign, malformed and orphaned entries", () => {
	const b = branch();
	const requestId = b.form();
	const entries: BranchEntryLike[] = [
		{
			type: "custom",
			customType: "other-extension",
			data: { ...(b.entries[0]?.data as object), requestId: "ask-foreign" },
		},
		{ type: "custom", customType: ASK_JOURNAL_ENTRY_TYPE },
		{ type: "custom", customType: ASK_JOURNAL_ENTRY_TYPE, data: "nope" },
		{
			type: "custom",
			customType: ASK_JOURNAL_ENTRY_TYPE,
			data: { v: 99, kind: "form", requestId: "ask-future", form: {} },
		},
		{
			type: "custom",
			customType: ASK_JOURNAL_ENTRY_TYPE,
			data: { v: 1, kind: "teleport", requestId },
		},
		// An outcome whose form lives on another branch.
		{
			type: "custom",
			customType: ASK_JOURNAL_ENTRY_TYPE,
			data: {
				v: 1,
				at: 1,
				kind: "outcome",
				requestId: "ask-elsewhere",
				outcomeId: "x",
				channel: "message",
				result: result(),
			},
		},
		{ type: "custom_message", customType: ASK_ANSWER_MESSAGE_TYPE },
		...b.entries,
		// A second form entry with the same id never replaces the first.
		{
			...b.entries[0],
			data: { ...(b.entries[0]?.data as object), mode: "background" },
		} as BranchEntryLike,
	];
	const state = replayJournal(entries);
	assert.deepEqual(
		state.records.map((record) => [record.requestId, record.mode]),
		[[requestId, "foreground"]]
	);
	assert.deepEqual(undeliveredOutcomes(state), []);
});

test("the panel queue merges queued and interrupted forms in request order", () => {
	const b = branch();
	const interrupted = b.form();
	const background = b.form("background");
	const live = b.form();
	const deferred = b.form();
	b.journal.recordDefer(deferred);
	const answered = b.form("background");
	b.journal.recordOutcome(answered, result("submitted"), "message");

	const ids = (liveIds: string[] = []) =>
		pendingForms(replayJournal(b.entries), new Set(liveIds)).map(
			(record) => record.requestId
		);
	assert.deepEqual(ids(), [interrupted, background, live, deferred]);
	// A blocking form on screen is open, not interrupted; once deferred it
	// is queued even while its tool call is still unwinding.
	assert.deepEqual(ids([live, deferred]), [interrupted, background, deferred]);

	// The conversation moving on drops interrupted forms, never queued ones.
	b.message("user");
	assert.deepEqual(ids(), [background, deferred]);
});

test("panel visibility follows the latest panel entry on the branch", () => {
	const b = branch();
	assert.equal(replayJournal(b.entries).panelHidden, false);
	const requestId = b.form("background");
	b.journal.recordPanel(true, requestId);
	assert.equal(replayJournal(b.entries).panelHidden, true);
	// A sibling branch that ends before the entry never hid the panel.
	assert.equal(replayJournal(b.entries.slice(0, 1)).panelHidden, false);
	b.journal.recordPanel(false);
	assert.equal(replayJournal(b.entries).panelHidden, false);
	assert.equal(replayJournal(b.entries).records.length, 1, "not a form record");

	const malformed = {
		type: "custom",
		customType: ASK_JOURNAL_ENTRY_TYPE,
		data: { v: 1, kind: "panel", requestId: "", at: 1, hidden: "yes" },
	};
	assert.equal(replayJournal([...b.entries, malformed]).panelHidden, false);
});

test("a dismissed or stale expired form is no longer offered", () => {
	let time = 1_000;
	const b = branch(() => time);
	const dismissed = b.form("background");
	const stale = b.form("background");
	const fresh = b.form("background");
	b.journal.recordOutcome(dismissed, result("expired"), "message");
	b.journal.recordOutcome(stale, result("expired"), "message");
	time = 6_000;
	b.journal.recordOutcome(fresh, result("expired"), "message");
	b.journal.recordDismiss(dismissed);
	const state = replayJournal(b.entries);
	const offered = (now: number, maxAgeMs: number) =>
		reopenableForms(state, { now, maxAgeMs }).map((record) => record.requestId);
	assert.deepEqual(offered(6_001, 3_000), [fresh]);
	assert.deepEqual(offered(6_001, 10_000), [stale, fresh]);
});

test("a correction names the outcome it supersedes and ends the offer", () => {
	const b = branch();
	const requestId = b.form("background");
	const expired = b.journal.recordOutcome(requestId, result("expired"), "message");
	const correction = b.journal.recordOutcome(
		requestId,
		result(),
		"message",
		expired.outcomeId
	);
	const state = replayJournal(b.entries);
	assert.equal(getRecord(state, requestId)?.outcome?.supersedes, expired.outcomeId);
	assert.equal(correction.supersedes, expired.outcomeId);
	assert.deepEqual(reopenableForms(state), []);
});

test("a stopped countdown is remembered across a rebuild", () => {
	const b = branch();
	const requestId = b.form("background");
	assert.equal(getRecord(replayJournal(b.entries), requestId)?.clockStopped, false);
	b.journal.recordExpiryStop(requestId, "interaction");
	assert.equal(getRecord(replayJournal(b.entries), requestId)?.clockStopped, true);
});
