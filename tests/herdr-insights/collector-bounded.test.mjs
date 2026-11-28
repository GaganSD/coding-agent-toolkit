import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { collectSnapshot } from "../../herdr-insights/mods/insights/collector.mjs";
import { normalizeConfig } from "../../herdr-insights/mods/insights/core/config.mjs";
import { scanSources } from "../../herdr-insights/mods/insights/core/scan.mjs";
import { emptyStore, snapshotRows } from "../../herdr-insights/mods/insights/core/store.mjs";

const piSource = [{
  id: "pi",
  label: "Pi",
  adapter: "pi",
  enabled: true,
  roots: ["~/.pi/agent/sessions"],
}];

function piSession(sessionId, input, timestamp = "2026-04-01T10:00:00Z") {
  return [
    JSON.stringify({ type: "session", id: sessionId, timestamp, cwd: "/repo/bounded" }),
    JSON.stringify({
      type: "message",
      id: `user-${sessionId}`,
      timestamp,
      message: { role: "user", content: "prompt" },
    }),
    JSON.stringify({
      type: "message",
      id: `assistant-${sessionId}`,
      timestamp,
      message: {
        role: "assistant",
        model: "bounded-model",
        provider: "bounded-provider",
        usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        stopReason: "stop",
        content: [],
      },
    }),
  ].map((line) => `${line}\n`).join("");
}

async function context(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const home = path.join(root, "home");
  const store = path.join(root, "data", "insights.json");
  await mkdir(path.join(home, ".pi", "agent", "sessions"), { recursive: true });
  return { root, home, store };
}

function sourceConfig() {
  return { sources: piSource };
}

test("tiny deterministic budgets converge to the one-shot oracle without retries", async () => {
  const bounded = await context("insights-bounded-");
  for (let index = 0; index < 7; index += 1) {
    await writeFile(
      path.join(bounded.home, ".pi", "agent", "sessions", `s${index}.jsonl`),
      piSession(`s${index}`, index + 1),
    );
  }
  const oracleStore = path.join(bounded.root, "oracle", "insights.json");
  const oracle = await collectSnapshot("configure", {
    store: oracleStore,
    home: bounded.home,
    config: sourceConfig(),
  });
  assert.equal(oracle.scan.status, "complete");

  let tick = Date.now();
  const fastClock = () => {
    tick += 1_000;
    return tick;
  };
  const first = await collectSnapshot("configure", {
    store: bounded.store,
    home: bounded.home,
    config: sourceConfig(),
    budgetMs: 1,
    now: fastClock,
  });
  assert.equal(first.scan.status, "partial", "the first slice is bounded");

  const statuses = [first.scan.status];
  let snapshot = first;
  for (let attempt = 0; attempt < 30 && snapshot.scan.status !== "complete"; attempt += 1) {
    snapshot = await collectSnapshot("snapshot", {
      store: bounded.store,
      home: bounded.home,
      budgetMs: 1,
      now: fastClock,
    });
    statuses.push(snapshot.scan.status);
  }
  assert.equal(snapshot.scan.status, "complete");
  assert.ok(statuses.length > 2, `expected several bounded slices, got ${statuses.join(",")}`);
  assert.deepEqual(snapshot.rows, oracle.rows);
  assert.equal(snapshot.scan.pendingFile, null);
  assert.equal(snapshot.stats.errors, 0);

  const saved = JSON.parse(await readFile(bounded.store, "utf8"));
  assert.equal(saved.scan.status, "complete");
  assert.equal(typeof saved.lastCompletedScanAt, "string");
  assert.equal(saved.scan.pendingFile, null);
});

test("plain JSONL continuation reads only the unfinished tail", async () => {
  const contextInfo = await context("insights-plain-tail-");
  const file = path.join(contextInfo.home, ".pi", "agent", "sessions", "big.jsonl");
  const filler = JSON.stringify({ type: "event", payload: "x".repeat(1024) });
  const lines = [piSession("plain-tail", 5)];
  for (let index = 0; index < 2_400; index += 1) lines.push(`${filler}\n`);
  lines.push(piSession("end-of-tail", 7));
  await writeFile(file, lines.join(""));
  const totalSize = (await stat(file)).size;
  assert.ok(totalSize > 2_000_000, "fixture must exceed one read chunk");

  const store = emptyStore(normalizeConfig(sourceConfig()));
  const first = await scanSources(store, {
    home: contextInfo.home,
    deadline: Date.now(),
    now: Date.now,
  });
  assert.equal(first.complete, false);
  assert.equal(first.stopped, true);
  assert.deepEqual(snapshotRows(store).map((row) => [row.tokens.input, row.messages]), [[5, 1]]);

  const second = await scanSources(store, { home: contextInfo.home });
  assert.equal(second.complete, true);
  assert.ok(second.stats.bytesRead < totalSize, "the accepted prefix is not reread");
  assert.deepEqual(snapshotRows(store).map((row) => [row.tokens.input, row.messages]).sort(), [[5, 1], [7, 1]]);

  const third = await scanSources(store, { home: contextInfo.home });
  assert.equal(third.stats.bytesRead, 0);
  assert.equal(third.stats.filesRead, 0);
});

test("a stop before a newline never commits a parseable mid-line prefix", async () => {
  const contextInfo = await context("insights-plain-boundary-");
  const file = path.join(contextInfo.home, ".pi", "agent", "sessions", "boundary.jsonl");
  const record = {
    type: "message",
    id: "assistant-boundary",
    timestamp: "2026-04-04T00:00:00Z",
    message: {
      role: "assistant",
      model: "boundary-model",
      provider: "boundary-provider",
      usage: { input: 1_234, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      stopReason: "stop",
      content: [],
    },
  };
  const chunkBytes = 256 * 1024;
  const head = Buffer.from(JSON.stringify(record));
  assert.ok(head.length < chunkBytes, "the valid prefix must fit in one chunk");
  // The first chunk is complete JSON followed by whitespace, so a premature
  // finish() would accept it. The non-whitespace suffix makes the whole line
  // invalid, and a cancellation inside that line must leave it uncommitted.
  // Budget exhaustion is not this case: a slice keeps reading until a newline
  // so the next refresh cannot repeat the same chunk forever.
  const prefix = Buffer.concat([head, Buffer.alloc(chunkBytes - head.length, 0x20)]);
  const suffix = Buffer.from("trailing-junk\n");
  await writeFile(file, Buffer.concat([prefix, suffix]));
  const totalSize = (await stat(file)).size;

  const store = emptyStore(normalizeConfig(sourceConfig()));
  let polls = 0;
  const first = await scanSources(store, {
    home: contextInfo.home,
    deadline: Date.now(),
    now: Date.now,
    // The first poll is the scan loop. Later polls are inside the open file,
    // so cancellation lands after the first chunk and before the newline.
    shouldStop: () => {
      polls += 1;
      return polls > 1;
    },
  });
  assert.equal(first.complete, false);
  assert.equal(first.stopped, true);
  assert.deepEqual(snapshotRows(store), [], "no phantom usage from the parseable prefix");
  const second = await scanSources(store, { home: contextInfo.home });
  assert.equal(second.complete, true);
  assert.equal(second.stats.bytesRead, totalSize, "continuation rereads the unfinished line");
  assert.deepEqual(snapshotRows(store), [], "the completed malformed line adds no usage");
});

test("an exhausted budget finishes a plain line longer than one read chunk", async () => {
  const contextInfo = await context("insights-long-line-");
  const file = path.join(contextInfo.home, ".pi", "agent", "sessions", "long.jsonl");
  const record = {
    type: "message",
    id: "assistant-long-line",
    timestamp: "2026-04-04T00:00:00Z",
    message: {
      role: "assistant",
      model: "long-model",
      provider: "long-provider",
      usage: { input: 9, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      stopReason: "stop",
      content: [{ type: "text", text: "z".repeat(300 * 1024) }],
    },
  };
  const line = `${JSON.stringify(record)}\n`;
  assert.ok(Buffer.byteLength(line) > 256 * 1024, "the line must span more than one chunk");
  await writeFile(file, line);
  const store = emptyStore(normalizeConfig(sourceConfig()));
  let result;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    result = await scanSources(store, {
      home: contextInfo.home,
      deadline: Date.now(),
      now: Date.now,
    });
    if (result.complete) break;
  }
  assert.equal(result.complete, true, "a long line must not be retried from the same offset");
  assert.equal(snapshotRows(store).reduce((sum, row) => sum + row.tokens.input, 0), 9);
  const again = await scanSources(store, {
    home: contextInfo.home,
    deadline: Date.now(),
    now: Date.now,
  });
  assert.equal(again.stats.bytesRead, 0, "the finished line is not read again");
  assert.equal(again.stats.filesRead, 0);
});

test("partial scans expose savedAt separately from the last completed scan", async () => {
  const contextInfo = await context("insights-timestamps-");
  for (let index = 0; index < 3; index += 1) {
    await writeFile(
      path.join(contextInfo.home, ".pi", "agent", "sessions", `s${index}.jsonl`),
      piSession(`t${index}`, index + 1),
    );
  }
  let tick = Date.parse("2026-04-02T00:00:00Z");
  const fastClock = () => {
    tick += 5_000;
    return tick;
  };
  const partial = await collectSnapshot("configure", {
    store: contextInfo.store,
    home: contextInfo.home,
    config: sourceConfig(),
    budgetMs: 1,
    now: fastClock,
  });
  assert.equal(partial.scan.status, "partial");
  assert.equal(partial.lastCompletedScanAt, null);
  const saved = JSON.parse(await readFile(contextInfo.store, "utf8"));
  assert.equal(saved.scan.status, "partial");
  assert.equal(saved.lastCompletedScanAt, null);
  assert.equal(typeof saved.lastScanAt, "string");
  assert.equal(partial.lastScanAt, saved.lastScanAt);
  assert.equal(partial.savedAt, saved.lastScanAt);
  assert.equal(typeof partial.generatedAt, "string");

  let complete = await collectSnapshot("snapshot", {
    store: contextInfo.store,
    home: contextInfo.home,
    budgetMs: 60_000,
    now: fastClock,
  });
  for (let attempt = 0; attempt < 10 && complete.scan.status !== "complete"; attempt += 1) {
    complete = await collectSnapshot("snapshot", {
      store: contextInfo.store,
      home: contextInfo.home,
      budgetMs: 60_000,
      now: fastClock,
    });
  }
  assert.equal(complete.scan.status, "complete");
  assert.equal(typeof complete.lastCompletedScanAt, "string");
  assert.ok(Date.parse(complete.lastCompletedScanAt) >= Date.parse(saved.lastScanAt));

  const warm = await collectSnapshot("snapshot", {
    store: contextInfo.store,
    home: contextInfo.home,
    budgetMs: 60_000,
    now: fastClock,
  });
  assert.equal(warm.lastCompletedScanAt, complete.lastCompletedScanAt);
});

test("a bounded scan never exposes rows from an unfinished archive", async () => {
  const { zstdCompressSync } = await import("node:zlib");
  const contextInfo = await mkdtemp(path.join(tmpdir(), "insights-archive-visibility-"));
  const home = path.join(contextInfo, "home");
  const sessions = path.join(home, ".codex", "sessions");
  await mkdir(sessions, { recursive: true });
  const lines = [
    JSON.stringify({ type: "session_meta", timestamp: "2026-04-03T00:00:00Z", payload: { id: "archive", cwd: "/repo", model_provider: "openai" } }),
    JSON.stringify({ type: "turn_context", timestamp: "2026-04-03T00:00:01Z", payload: { turn_id: "t", model: "archive-model", cwd: "/repo" } }),
  ];
  for (let index = 0; index < 20_000; index += 1) {
    lines.push(JSON.stringify({
      type: "event_msg",
      timestamp: "2026-04-03T00:00:02Z",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
          total_token_usage: { input_tokens: index + 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
        },
      },
    }));
  }
  await writeFile(path.join(sessions, "big.jsonl.zst"), zstdCompressSync(lines.join("\n")));
  const store = emptyStore(normalizeConfig({
    sources: [{
      id: "codex",
      label: "Codex",
      adapter: "codex",
      enabled: true,
      roots: ["~/.codex/sessions"],
    }],
  }));
  const result = await scanSources(store, {
    home,
    deadline: Date.now(),
    now: Date.now,
  });
  assert.equal(result.abortedFile?.path?.endsWith("big.jsonl.zst"), true);
  assert.deepEqual(snapshotRows(store), []);

  // A deliberate budget stop is not corruption: retrying without a budget--
  // or the promoted worker--must index the same valid archive normally.
  const retry = await scanSources(store, {
    home,
    deadline: Date.now() + 60_000,
    now: Date.now,
  });
  assert.equal(retry.complete, true);
  assert.equal(retry.abortedFile, null);
  assert.equal(retry.stats.errors, 0);
  assert.deepEqual(snapshotRows(store).map((row) => [row.tokens.total, row.messages]), [[20_000, 20_000]]);
});
