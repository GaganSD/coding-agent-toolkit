import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ASK_CONFIG } from "../src/config/defaults.ts";
import {
	createQuestionWaitingNotification,
	notifyQuestionWaiting,
} from "../src/notifications.ts";

test("notification payload uses question label before prompt", () => {
	const payload = createQuestionWaitingNotification({
		label: "Scope",
		prompt: "What should we change?",
	});

	assert.deepEqual(payload, {
		event: "question.waiting",
		title: "pi ask",
		message: "Question waiting: Scope",
	});
});

test("notification payload falls back to prompt and compacts whitespace", () => {
	const payload = createQuestionWaitingNotification({
		label: "",
		prompt: "What\nshould\twe change?",
	});

	assert.equal(payload.message, "Question waiting: What should we change?");
});

test("notification title uses a single-lined form title or falls back when blank", () => {
	const titled = createQuestionWaitingNotification(
		{ label: "Scope", prompt: "Prompt" },
		" Storage\n plan "
	);
	assert.equal(titled.title, "Storage plan");

	const blank = createQuestionWaitingNotification(
		{ label: "Scope", prompt: "Prompt" },
		"   "
	);
	assert.equal(blank.title, "pi ask");
});

test("notification boundaries preserve extended graphemes in messages and titles", () => {
	for (const grapheme of ["😀", "👩🏽‍💻", "👨‍👩‍👧‍👦", "🇨🇳", "e\u0301"]) {
		const subject = { label: `${"a".repeat(100)}${grapheme}`, prompt: "Prompt" };
		const title = `${"a".repeat(78)}${grapheme}`;
		const exact = createQuestionWaitingNotification(
			{ ...subject, label: `${subject.label}b` },
			`${title}b`
		);
		assert.equal(exact.message, `Question waiting: ${subject.label}b`);
		assert.equal(exact.title, `${title}b`);

		const truncated = createQuestionWaitingNotification(
			{ ...subject, label: `${subject.label}bc` },
			`${title}bc`
		);
		assert.equal(truncated.message, `Question waiting: ${subject.label}…`);
		assert.equal(truncated.title, `${title}…`);
	}
});

test("notification message follows PI_ASK_LOCALE", () => {
	const saved = process.env.PI_ASK_LOCALE;
	process.env.PI_ASK_LOCALE = "zh";
	try {
		const payload = createQuestionWaitingNotification({
			label: "Scope",
			prompt: "Prompt",
		});
		assert.equal(payload.message, "等待回答的问题：Scope");
	} finally {
		if (saved === undefined) delete process.env.PI_ASK_LOCALE;
		else process.env.PI_ASK_LOCALE = saved;
	}
});

test("disabled notifications do not ring the configured bell", async (t) => {
	const original = process.stdout.write;
	let bells = 0;
	t.mock.method(process.stdout, "write", (...args: unknown[]) => {
		if (args[0] === "\x07") {
			bells += 1;
			return true;
		}
		return Reflect.apply(original, process.stdout, args);
	});
	await notifyQuestionWaiting(
		{
			...DEFAULT_ASK_CONFIG,
			notifications: { channels: ["bell"], enabled: false },
		},
		createQuestionWaitingNotification({ label: "Scope", prompt: "Prompt" })
	);

	assert.equal(bells, 0);
});

test("a failed notification command does not block later commands from receiving the payload", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-ask-notification-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const output = join(root, "payload.json");
	const encoded = Buffer.from(output).toString("base64");
	const recordPayload = `node -e 'const e = process.env; require("node:fs").writeFileSync(Buffer.from("${encoded}", "base64").toString(), JSON.stringify([e.ASK_NOTIFY_EVENT, e.ASK_NOTIFY_TITLE, e.ASK_NOTIFY_MESSAGE]))'`;
	const succeeded = await notifyQuestionWaiting(
		{
			...DEFAULT_ASK_CONFIG,
			notifications: {
				channels: [
					{ command: "node -e 'process.exit(3)'", type: "command" },
					{ command: recordPayload, type: "command" },
				],
				enabled: true,
			},
		},
		createQuestionWaitingNotification({ label: "Scope", prompt: "Prompt" })
	);

	assert.equal(succeeded, false);
	assert.deepEqual(JSON.parse(await readFile(output, "utf8")), [
		"question.waiting", "pi ask", "Question waiting: Scope",
	]);
});
