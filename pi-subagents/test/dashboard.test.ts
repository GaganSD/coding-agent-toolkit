import test from "node:test";
import assert from "node:assert/strict";
import { backgroundTaskSnapshot } from "../src/dashboard.ts";
import type { RunRecord } from "../src/types.ts";

function run(state: RunRecord["state"]): RunRecord {
  return { id: state, owner: "owner", agent: "reviewer", mode: "inspect", task: "Review the changes", cwd: "/repo", workspace: "/repo", model: "fixture/test", thinking: "off", state, startedAt: "2026-10-09T12:00:00.000Z", elapsedMs: 1000, metadataPath: "/private/run.json", pid: 42, sessionId: "native-session", question: { id: "q", message: "PRIVATE QUESTION" } };
}

test("display snapshots preserve exact owner/id and state without exporting authority or private questions", () => {
  const snapshot = backgroundTaskSnapshot("owner", [run("running"), run("waiting_for_agent"), run("completed"), run("cancelled"), run("failed"), run("cleanup_unknown")]);
  assert.equal(snapshot.version, 1); assert.equal(snapshot.source, "pi-subagents"); assert.equal(snapshot.sessionId, "owner");
  assert.deepEqual(snapshot.tasks.map(task => task.state), ["running", "waiting", "cleanup_unknown"]);
  assert.equal(snapshot.tasks[0]!.id, "running"); assert.equal(snapshot.tasks[0]!.pid, 42);
  assert.equal(snapshot.tasks[0]!.startedAt, Date.parse("2026-10-09T12:00:00.000Z"));
  assert.match(snapshot.tasks[0]!.detail, /PID is shared/);
  const json = JSON.stringify(snapshot);
  for (const privateText of ["PRIVATE QUESTION", "metadataPath", "/private/run.json", "question", '"owner":', "workspace"]) assert(!json.includes(privateText));
});

test("usage totals include settled spend, exclude unknown accounting, and do not duplicate rows", () => {
  const usage = { input: 12300, output: 1100, cacheRead: 2000, cacheWrite: 30, cost: 0.04 };
  const records = [{ ...run("running"), usage }, { ...run("completed"), usage }, run("failed")];
  const snapshot = backgroundTaskSnapshot("owner", records);
  assert.deepEqual(snapshot.totals, { runs: 3, measuredRuns: 2, usage: { input: 24600, output: 2200, cacheRead: 4000, cacheWrite: 60, cost: 0.08 } });
  assert.equal(snapshot.tasks.length, 1);
  assert.deepEqual(snapshot.tasks[0]!.usage, usage);
  assert.deepEqual(backgroundTaskSnapshot("owner", [run("completed")]).totals, { runs: 1, measuredRuns: 0 });
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  assert.deepEqual(backgroundTaskSnapshot("owner", [{ ...run("failed"), usage: zero }]).totals, { runs: 1, measuredRuns: 1, usage: zero });
  const partial = backgroundTaskSnapshot("owner", [{ ...run("cleanup_unknown"), usage, usagePartial: true }]);
  assert.equal(partial.tasks[0]!.usagePartial, true);
  assert.deepEqual(partial.totals, { runs: 1, measuredRuns: 0, partialRuns: 1, usage });
  assert.equal(usage.cost, 0.04, "aggregation never mutates a run");
  assert.deepEqual(backgroundTaskSnapshot("owner", records.map(record => ({ ...record, elapsedMs: record.elapsedMs + 1000 }))), snapshot,
    "clock-only updates do not change the snapshot or trigger downstream accounting work");
});

test("task labels are bounded, a blank snapshot clears only this owner's source", () => {
  const snapshot = backgroundTaskSnapshot("owner", [{ ...run("starting"), task: "x ".repeat(10000) }]);
  assert(snapshot.tasks[0]!.label.length < 200);
  assert.deepEqual(backgroundTaskSnapshot("owner", []), { version: 1, source: "pi-subagents", sessionId: "owner", totals: { runs: 0, measuredRuns: 0 }, tasks: [] });
});

test("dashboard capacity applies to live and uncertain runs, not their failed history", () => {
  const history = Array.from({ length: 100 }, (_, i) => ({ ...run("failed"), id: `failed-${i}` }));
  const live = Array.from({ length: 70 }, (_, i) => ({ ...run("running"), id: `live-${i}` }));
  const snapshot = backgroundTaskSnapshot("owner", [...history, run("cleanup_unknown"), ...live]);
  assert.equal(snapshot.tasks.length, 64, "limit matches the dashboard's per-source capacity");
  assert.equal(snapshot.tasks.filter(task => task.state === "cleanup_unknown").length, 1);
  assert.equal(snapshot.tasks.filter(task => task.state === "running").length, 63);
  assert.equal(snapshot.totals.runs, 171, "the display cap does not hide accounting coverage");
});
