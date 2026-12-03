import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { beginStoreTransaction, emptyStore, newFileEntry, resetFileEntry, rollbackStoreTransaction } from "../../herdr-insights/mods/insights/core/store.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const collector = path.join(here, "../../herdr-insights", "mods", "insights", "collector.mjs");

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [collector, ...args], {
      env: { ...process.env, TZ: "UTC" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function assistantMessage(id, overrides = {}) {
  return JSON.stringify({
    role: "assistant",
    tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 200, write: 20 } },
    modelID: "gpt-test",
    providerID: "openai",
    path: { cwd: "/repo/insights" },
    time: { created: 1790400000000, completed: 1790400005000 },
    ...overrides,
  });
}

const CREATED = 1790400000000;

function v2Schema(db) {
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT NOT NULL, time_created INTEGER NOT NULL, fork_session_id TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE event (id TEXT PRIMARY KEY, aggregate_id TEXT NOT NULL, created INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX event_aggregate_type_seq_idx ON event (aggregate_id, type);
  `);
}

function v2Assistant(overrides = {}) {
  return JSON.stringify({
    model: { id: "v2-model", providerID: "v2-provider" },
    tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 200, write: 20 } },
    time: { created: CREATED, completed: CREATED + 5000 },
    ...overrides,
  });
}

async function env({ legacy = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "insights-opencode-"));
  const home = path.join(root, "home");
  const share = path.join(home, ".local", "share", "opencode");
  const store = path.join(root, "data", "insights.json");
  await mkdir(share, { recursive: true });
  const filename = path.join(share, "opencode.db");
  const db = new DatabaseSync(filename);
  if (legacy) db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)");
  return { root, home, share, store, filename, db };
}

async function snapshot(context) {
  const result = await run(["snapshot", "--store", context.store, "--home", context.home]);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("OpenCode adapter reads assistant usage from the SQLite store", async (t) => {
  const context = await env();
  t.after(() => rm(context.root, { recursive: true, force: true }));
  const insert = context.db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
  insert.run("m-user", "ses-1", 1790399990000, JSON.stringify({ role: "user" }));
  insert.run("m-zero", "ses-1", 1790399995000, assistantMessage("m-zero", {
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }));
  insert.run("m-1", "ses-1", 1790400000000, assistantMessage("m-1"));
  insert.run("m-2", "ses-2", 1790400100000, assistantMessage("m-2", {
    modelID: "global.xai.grok-4.6",
    providerID: "bedrock-mantle",
    time: { created: 1790400100000, completed: 1790400100000 },
  }));
  context.db.close();

  const sources = [{ id: "opencode", label: "OpenCode", adapter: "opencode", enabled: true, roots: ["~/.local/share/opencode"] }];
  const configured = await run([
    "configure",
    "--store", context.store,
    "--home", context.home,
    "--config", JSON.stringify({ sources }),
  ]);
  assert.equal(configured.code, 0, configured.stderr);
  const first = JSON.parse(configured.stdout);

  const rows = first.rows.filter((row) => row.harness === "opencode");
  assert.equal(rows.length, 2, "one row per session/model bucket");
  const totals = rows.reduce((sum, row) => ({
    input: sum.input + row.tokens.input,
    output: sum.output + row.tokens.output,
    cacheRead: sum.cacheRead + row.tokens.cacheRead,
    cacheWrite: sum.cacheWrite + row.tokens.cacheWrite,
    reasoning: sum.reasoning + row.tokens.reasoning,
  }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
  assert.deepEqual(totals, { input: 200, output: 80, cacheRead: 400, cacheWrite: 40, reasoning: 20 });
  const grok = rows.find((row) => row.model === "global.xai.grok-4.6");
  assert.equal(grok.provider, "bedrock-mantle");
  assert.equal(grok.project, "/repo/insights");
  assert.equal(rows.find((row) => row.session === "ses-1").longestTaskMs, 5000);
  assert.equal(first.stats.errors, 0);

  // A second run fingerprints the database and reads nothing again.
  const second = await snapshot(context);
  assert.equal(second.stats.unchangedFiles, 1);
  assert.equal(second.stats.filesRead, 0);

  // New assistant rows append usage without double counting the old ones.
  const db = new DatabaseSync(path.join(context.share, "opencode.db"));
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(
    "m-3",
    "ses-1",
    1790400200000,
    assistantMessage("m-3", { tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } } }),
  );
  db.close();
  const third = await snapshot(context);
  const sesOne = third.rows.filter((row) => row.harness === "opencode" && row.session === "ses-1");
  const sesOneTotals = sesOne.reduce((sum, row) => sum + row.tokens.input + row.tokens.output, 0);
  assert.equal(sesOneTotals, 100 + 40 + 50 + 10);
  assert.equal(third.stats.filesRead, 1);
});

test("OpenCode v2 reads usage, excludes copied fork history, and counts compaction without a message", async (t) => {
  const context = await env({ legacy: false });
  t.after(() => rm(context.root, { recursive: true, force: true }));
  const { db } = context;
  v2Schema(db);
  const session = db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)");
  session.run("main", "/repo/main", CREATED, null);
  session.run("fork", "/repo/fork", CREATED + 10000, "main");
  const message = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)");
  message.run("user", "main", "user", CREATED, "{}");
  message.run("reply", "main", "assistant", CREATED, v2Assistant());
  message.run("errored", "main", "assistant", CREATED, v2Assistant({ tokens: undefined, error: { type: "unknown" } }));
  message.run("fork-copy", "fork", "assistant", CREATED, v2Assistant());
  message.run("fork-new", "fork", "assistant", CREATED + 10000, v2Assistant({ time: undefined, tokens: { reasoning: 20 } }));
  message.run("compaction", "main", "compaction", CREATED, v2Assistant());
  const event = db.prepare("INSERT INTO event VALUES (?, ?, ?, ?, ?)");
  event.run("reply", "main", CREATED + 1, "session.usage.recorded.1", JSON.stringify({ source: "compaction", tokens: { input: 5, output: 4, reasoning: 2 } }));
  event.run("title", "main", CREATED, "session.usage.recorded.1", JSON.stringify({ source: "title", tokens: { input: 10000 } }));
  event.run("other", "main", CREATED, "session.updated.1", "{not relevant");
  db.close();

  const first = await snapshot(context);
  assert.equal(first.stats.errors, 0);
  assert.equal(first.rows.length, 2);
  const reply = first.rows.find((row) => row.session === "main" && row.provider === "v2-provider");
  assert.equal(reply.model, "v2-model");
  assert.equal(reply.project, "/repo/main");
  assert.equal(reply.day, new Date(CREATED).toISOString().slice(0, 10));
  assert.equal(reply.messages, 1);
  assert.deepEqual(reply.tokens, { input: 105, output: 56, reasoning: 12, cacheRead: 200, cacheWrite: 20, total: 381 });
  assert.equal(reply.longestTaskMs, 5000);
  const fork = first.rows.find((row) => row.session === "fork");
  assert.equal(fork.messages, 1);
  assert.equal(fork.tokens.total, 20);
  assert.equal(fork.tokens.reasoning, 20);
  assert.equal(fork.project, "/repo/fork");
  const warm = await snapshot(context);
  assert.deepEqual(warm.rows, first.rows);
  assert.equal(warm.stats.filesRead, 0);
});

test("OpenCode compaction uses the preceding model switch or falls back to the session model", async (t) => {
  const context = await env({ legacy: false });
  t.after(() => rm(context.root, { recursive: true, force: true }));
  const { db } = context;
  v2Schema(db);
  db.exec("ALTER TABLE session_v2 ADD COLUMN model TEXT");
  const mainModel = { providerID: "fallback-provider", id: "fallback-model" };
  db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)").run("main", "/repo/main", CREATED, null, JSON.stringify(mainModel));
  const message = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)");
  message.run("switch", "main", "model-switched", CREATED + 5, JSON.stringify({ model: { providerID: "switched-provider", id: "switched-model" } }));
  message.run("later", "main", "model-switched", CREATED + 15, JSON.stringify({ model: { providerID: "later-provider", id: "later-model" } }));
  const event = db.prepare("INSERT INTO event VALUES (?, ?, ?, ?, ?)");
  event.run("first", "main", CREATED + 1, "session.usage.recorded.1", JSON.stringify({ source: "compaction", tokens: { input: 2 } }));
  event.run("second", "main", CREATED + 10, "session.usage.recorded.1", JSON.stringify({ source: "compaction", tokens: { input: 3 } }));
  db.close();

  const first = await snapshot(context);
  assert.equal(first.stats.errors, 0);
  assert.deepEqual(first.rows.map((row) => [row.model, row.provider, row.tokens.input, row.messages]).sort(), [
    ["fallback-model", "fallback-provider", 2, 0],
    ["switched-model", "switched-provider", 3, 0],
  ]);
});

test("OpenCode reparses a pre-v2 checkpoint and prefers v2 records in a mixed database", async (t) => {
  const context = await env();
  t.after(() => rm(context.root, { recursive: true, force: true }));
  const legacy = context.db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
  legacy.run("shared", "migrated", CREATED, assistantMessage("shared", { tokens: { input: 999 } }));
  legacy.run("legacy-only", "legacy", CREATED, assistantMessage("legacy-only"));
  context.db.close();
  const before = await snapshot(context);
  assert.equal(before.rows.find((row) => row.session === "migrated").tokens.input, 999);

  const db = new DatabaseSync(context.filename);
  v2Schema(db);
  db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("migrated", "/repo/migrated", CREATED, null);
  db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("shared", "migrated", "assistant", CREATED, v2Assistant());
  db.close();
  // Force the prior parser's checkpoint to match the file fingerprint. A
  // version change alone must invalidate the store, even without new writes.
  const info = await stat(context.filename);
  const saved = JSON.parse(await readFile(context.store, "utf8"));
  const entry = Object.values(saved.files)[0];
  entry.state.opencodeParserVersion = 2;
  entry.state.opencodeFingerprint = `${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}:0:0`;
  await writeFile(context.store, JSON.stringify(saved));

  const after = await snapshot(context);
  assert.equal(after.stats.errors, 0);
  assert.equal(after.stats.filesRead, 1);
  assert.equal(after.rows.length, 2);
  const migrated = after.rows.find((row) => row.session === "migrated");
  assert.equal(migrated.messages, 1);
  assert.equal(migrated.tokens.input, 100);
  assert.equal(migrated.tokens.output, 50);
  assert.equal(migrated.project, "/repo/migrated");
  assert.deepEqual(after.rows.find((row) => row.session === "legacy"), before.rows.find((row) => row.session === "legacy"));
});

test("OpenCode rereads WAL-only activity and dedups compaction across database copies", async (t) => {
  const context = await env({ legacy: false });
  t.after(() => rm(context.root, { recursive: true, force: true }));
  v2Schema(context.db);
  context.db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("main", "/repo/main", CREATED, null);
  context.db.close();

  const db = new DatabaseSync(context.filename);
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  const before = await snapshot(context);
  assert.equal(before.rows.length, 0);
  const oldStat = await stat(context.filename);
  db.prepare("INSERT INTO event VALUES (?, ?, ?, ?, ?)").run("compact", "main", CREATED, "session.usage.recorded.1", JSON.stringify({ source: "compaction", tokens: { input: 10 } }));
  assert.equal((await stat(context.filename)).mtimeMs, oldStat.mtimeMs);
  const after = await snapshot(context);
  assert.equal(after.stats.filesRead, 1);
  assert.equal(after.rows[0].tokens.input, 10);
  assert.equal(after.rows[0].messages, 0);

  db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("reply", "main", "assistant", CREATED, v2Assistant());
  const timed = await snapshot(context);
  assert.equal(timed.rows.find((row) => row.model === "v2-model").longestTaskMs, 5000);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const copyDir = path.join(context.share, "copy");
  await mkdir(copyDir);
  await copyFile(context.filename, path.join(copyDir, "opencode.db"));
  const copied = await snapshot(context);
  assert.deepEqual(copied.rows, timed.rows);
  // Reset the owning DB: the copy keeps all usage and the message's duration
  // without adding a phantom assistant message for the compaction event.
  db.exec("DELETE FROM event; DELETE FROM session_message");
  const transferred = await snapshot(context);
  assert.deepEqual(transferred.rows, timed.rows);
});

test("OpenCode prefers v2 over v1 in separate database copies in either discovery order", async (t) => {
  for (const v2First of [false, true]) {
    const context = await env({ legacy: !v2First });
    t.after(() => rm(context.root, { recursive: true, force: true }));
    const other = new DatabaseSync(path.join(context.share, "opencode-other.db"));
    const [v2, v1] = v2First ? [context.db, other] : [other, context.db];
    if (v2First) v1.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)");
    v1.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("shared", "main", CREATED, assistantMessage("shared", { tokens: { input: 999 } }));
    v2Schema(v2);
    v2.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("main", "/repo/v2", CREATED, null);
    v2.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("shared", "main", "assistant", CREATED, v2Assistant({ time: { created: CREATED, completed: CREATED + 1000 } }));
    v1.close();
    v2.close();

    const first = await snapshot(context);
    assert.equal(first.stats.files, 2);
    assert.equal(first.rows.length, 1);
    assert.equal(first.rows[0].tokens.input, 100);
    assert.equal(first.rows[0].project, "/repo/v2");
    assert.equal(first.rows[0].activeMs, 1000);
    assert.equal(first.rows[0].longestTaskMs, 1000);
    const warm = await snapshot(context);
    assert.deepEqual(warm.rows, first.rows);
    const changed = new DatabaseSync(v2First ? context.filename : path.join(context.share, "opencode-other.db"));
    changed.exec("DELETE FROM session_message");
    changed.close();
    const fallback = await snapshot(context);
    assert.equal(fallback.rows.length, 1);
    assert.equal(fallback.rows[0].tokens.input, 999);
    assert.equal(fallback.rows[0].project, "/repo/insights");
    assert.equal(fallback.rows[0].activeMs, 5000);
  }
});

test("OpenCode's fork exclusions also suppress matching usage in a separate v1 copy", async (t) => {
  const context = await env();
  t.after(() => rm(context.root, { recursive: true, force: true }));
  const legacy = "INSERT INTO message VALUES (?, ?, ?, ?)";
  const forked = ["fork-copy", "fork", CREATED, assistantMessage("fork-copy")];
  context.db.prepare(legacy).run(...forked);
  v2Schema(context.db);
  context.db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("fork", "/repo/fork", CREATED + 1000, "parent");
  context.db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(forked[0], "fork", "assistant", CREATED, v2Assistant());
  context.db.close();
  assert.deepEqual((await snapshot(context)).rows, []);

  const backup = new DatabaseSync(path.join(context.share, "opencode-backup.db"));
  backup.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)");
  backup.prepare(legacy).run(...forked);
  backup.close();
  const after = await snapshot(context);
  assert.equal(after.stats.files, 2);
  assert.deepEqual(after.rows, []);
});

test("OpenCode duration belongs to the file that first reports completion", async (t) => {
  const context = await env({ legacy: false });
  t.after(() => rm(context.root, { recursive: true, force: true }));
  const write = (db, data) => {
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("main", "/repo/main", CREATED, null);
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("reply", "main", "assistant", CREATED, data);
  };
  v2Schema(context.db);
  write(context.db, v2Assistant({ time: { created: CREATED } }));
  context.db.close();
  const before = await snapshot(context);
  assert.equal(before.rows[0].longestTaskMs, 0);

  const filename = path.join(context.share, "opencode-completed.db");
  const completed = new DatabaseSync(filename);
  v2Schema(completed);
  write(completed, v2Assistant());
  completed.close();
  assert.equal((await snapshot(context)).rows[0].longestTaskMs, 5000);
  const changed = new DatabaseSync(filename);
  changed.exec("DELETE FROM session_message");
  changed.close();
  assert.deepEqual((await snapshot(context)).rows, before.rows);
});

test("OpenCode scans a configured custom filename but ignores arbitrary files in a root folder", async (t) => {
  const context = await env({ legacy: false });
  t.after(() => rm(context.root, { recursive: true, force: true }));
  context.db.close();
  await rm(context.filename);
  const custom = path.join(context.share, "work.db");
  const db = new DatabaseSync(custom);
  v2Schema(db);
  db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("main", "/repo/main", CREATED, null);
  db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("reply", "main", "assistant", CREATED, v2Assistant());
  db.close();
  await copyFile(custom, path.join(context.share, "opencode-next.db"));
  assert.equal((await snapshot(context)).sourceStats.opencode.status, "empty");
  const config = { sources: [{ id: "opencode", label: "OpenCode", adapter: "opencode", enabled: true, roots: [custom] }] };
  const result = await run(["configure", "--store", context.store, "--home", context.home, "--config", JSON.stringify(config)]);
  assert.equal(result.code, 0, result.stderr);
  const configured = JSON.parse(result.stdout);
  assert.equal(configured.sourceStats.opencode.files, 1);
  assert.equal(configured.rows[0].tokens.total, 370);
});

test("OpenCode keeps mixed-schema history when the v2 layout becomes incompatible", async (t) => {
  const context = await env();
  t.after(() => rm(context.root, { recursive: true, force: true }));
  v2Schema(context.db);
  context.db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("main", "/repo/main", CREATED, null);
  context.db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("reply", "main", "assistant", CREATED, v2Assistant());
  const before = await snapshot(context);
  assert.equal(before.rows.length, 1);
  context.db.exec("ALTER TABLE session_v2 RENAME COLUMN directory TO future_path");
  context.db.close();
  const partial = await snapshot(context);
  assert.deepEqual(partial.rows, before.rows);
  assert.match(partial.warnings.join(" "), /unsupported OpenCode database schema/);
  assert.equal(partial.stats.errors, 0);
});

test("OpenCode preserves checkpointed compaction usage if the event layout disappears", async (t) => {
  const context = await env({ legacy: false });
  t.after(() => rm(context.root, { recursive: true, force: true }));
  v2Schema(context.db);
  context.db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("main", "/repo/main", CREATED, null);
  context.db.prepare("INSERT INTO event VALUES (?, ?, ?, ?, ?)").run("compact", "main", CREATED, "session.usage.recorded.1", JSON.stringify({ source: "compaction", tokens: { input: 10 } }));
  const before = await snapshot(context);
  assert.equal(before.rows[0].tokens.input, 10);
  context.db.exec("ALTER TABLE event RENAME TO event_future");
  context.db.close();
  const after = await snapshot(context);
  assert.deepEqual(after.rows, before.rows);
  assert.match(after.warnings.join(" "), /unsupported OpenCode database schema/);
});

test("OpenCode skips unsafe SQLite timestamps without dropping valid v2 usage", async (t) => {
  const context = await env({ legacy: false });
  t.after(() => rm(context.root, { recursive: true, force: true }));
  v2Schema(context.db);
  context.db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?)").run("main", "/repo/main", CREATED, null);
  const insert = context.db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)");
  insert.run("wide-integer", "main", "assistant", 9223372036854775807n, v2Assistant());
  insert.run("wide-text", "main", "assistant", "x".repeat(16 * 1024 * 1024 + 1), v2Assistant());
  insert.run("valid", "main", "assistant", CREATED, v2Assistant({ time: undefined }));
  context.db.close();
  const first = await snapshot(context);
  assert.equal(first.rows.length, 1);
  assert.equal(first.rows[0].messages, 1);
  assert.match(first.warnings.join(" "), /2 malformed message rows/);
});

test("aborting an OpenCode rescan restores a task list beyond the JS argument limit", () => {
  const store = emptyStore();
  const entry = newFileEntry(store, { sourceId: "opencode", adapter: "opencode", path: "/opencode.db" });
  const tasks = Array.from({ length: 200_000 }, (_, i) => `task-${i}`);
  entry.tasks = [...tasks];
  const tx = beginStoreTransaction(store, { fileId: entry.id });
  resetFileEntry(store, entry);
  assert.equal(entry.tasks.length, 0);
  assert.equal(rollbackStoreTransaction(tx), true);
  assert.deepEqual(entry.tasks, tasks);
});

test("OpenCode notices unfamiliar schemas without erasing previously scanned usage", async (t) => {
  const context = await env();
  t.after(() => rm(context.root, { recursive: true, force: true }));
  context.db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run("legacy", "legacy", CREATED, assistantMessage("legacy"));
  context.db.close();
  const before = await snapshot(context);
  const db = new DatabaseSync(context.filename);
  db.exec("DROP TABLE message; CREATE TABLE session_message (future TEXT)");
  db.close();

  const skipped = await snapshot(context);
  assert.equal(skipped.stats.errors, 0);
  assert.match(skipped.warnings.join(" "), /unsupported OpenCode database schema/);
  assert.deepEqual(skipped.rows, before.rows);
  const warm = await snapshot(context);
  assert.equal(warm.stats.filesRead, 0);
  assert.match(warm.warnings.join(" "), /unsupported OpenCode database schema/);
  await writeFile(context.filename, "not SQLite");
  const corrupt = await snapshot(context);
  assert.equal(corrupt.sourceStats.opencode.status, "error");
  assert.match(corrupt.warnings.join(" "), /scan failed/);
  assert.deepEqual(corrupt.rows, before.rows);
});

test("OpenCode malformed message rows report bounded warnings, including on unchanged scans", async (t) => {
  const context = await env();
  t.after(() => rm(context.root, { recursive: true, force: true }));
  const insert = context.db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
  insert.run("valid", "ses", 1790400000000, assistantMessage("valid"));
  for (let index = 0; index < 100; index += 1) insert.run(`bad-${index}`, "ses", 1790400000000, "{SECRET_CORRUPT_ROW");
  const oversized = " ".repeat(16 * 1024 * 1024 + 1);
  const message = assistantMessage("oversized");
  insert.run("large-data", "ses", 1790400000000, message + oversized);
  insert.run(oversized, "ses", 1790400000000, message);
  insert.run("large-session", oversized, 1790400000000, message);
  context.db.close();
  const first = await snapshot(context);
  assert.equal(first.sourceStats.opencode.status, "error");
  assert.equal(first.sourceStats.opencode.errors, 1, "aggregate corrupt rows into one bounded warning");
  assert.match(first.warnings.join("\n"), /103 malformed message rows/);
  assert.equal(first.rows[0].messages, 1);
  assert.equal(JSON.stringify(first).includes("SECRET_CORRUPT_ROW"), false);
  const warm = await snapshot(context);
  assert.equal(warm.stats.filesRead, 0);
  assert.equal(warm.sourceStats.opencode.status, "error", "cached malformed state must not become falsely healthy");
});

test("OpenCode keeps the SQLite statement alive when GC runs during iteration", async (t) => {
  const context = await env();
  t.after(() => rm(context.root, { recursive: true, force: true }));
  const insert = context.db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
  insert.run("valid", "ses", 1790400000000, assistantMessage("valid"));
  for (let i = 0; i < 3; i++) insert.run(`bad-${i}`, "ses", 1790400000000, "{malformed");
  context.db.close();

  const core = new URL("../../herdr-insights/mods/insights/core/", import.meta.url);
  const script = `
    import assert from "node:assert/strict";
    import { scanSources } from ${JSON.stringify(new URL("scan.mjs", core).href)};
    import { emptyStore, snapshotRows } from ${JSON.stringify(new URL("store.mjs", core).href)};
    const store = emptyStore();
    let collected = false;
    const result = await scanSources(store, { home: process.argv[1], now: () => {
      if (!collected) globalThis.gc();
      collected = true;
      return Date.now();
    } });
    assert.ok(collected, "GC ran while the iterator was live");
    assert.match(result.warnings.join(" "), /3 malformed message rows/);
    assert.equal(snapshotRows(store)[0].messages, 1);
  `;
  await promisify(execFile)(process.execPath, ["--expose-gc", "--input-type=module", "-e", script, context.home]);
});
