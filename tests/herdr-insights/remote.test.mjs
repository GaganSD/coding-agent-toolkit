import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { deriveDashboard } from "../../herdr-insights/mods/insights/analytics.js";
import { mergeSnapshots } from "../../herdr-insights/mods/insights/merge.mjs";
import { run as runPresenter } from "../../herdr-insights/mods/insights/presenter.mjs";
import { normalizeConfig } from "../../herdr-insights/mods/insights/core/config.mjs";
import { buildRemoteBundle, loadMachineRecords } from "../../herdr-insights/mods/insights/core/machines.mjs";
import { addUsage, dedupKeyFor, emptyStore, newFileEntry, saveStore, snapshotRows } from "../../herdr-insights/mods/insights/core/store.mjs";
import {
  installCommand,
  machineFileStem,
  MAX_INSTALL_BYTES,
  MAX_REMOTE_METADATA_BYTES,
  MAX_ROW_COUNT,
  MAX_ROWS_BYTES,
  MAX_ROWS_CHARS,
  MAX_ROWS_ENVELOPE_BYTES,
  parseProbe,
  parseRows,
  probeCommand,
  rowsCommand,
  rowsFileText,
  stateFileText,
  syncMachine,
  timeZoneStoreKey,
} from "../../herdr-insights/mods/insights/remote.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const modDir = path.resolve(here, "../../herdr-insights/mods/insights");
const fixtures = path.join(here, "fixtures");

function envelope(rows = [], extra = {}) {
  return {
    kind: "insights-remote-rows",
    version: 1,
    generatedAt: "2026-11-13T00:00:00.000Z",
    lastScanAt: "2026-11-13T00:00:00.000Z",
    lastCompletedScanAt: "2026-11-13T00:00:00.000Z",
    rowCount: rows.length,
    rows: gzipSync(JSON.stringify(rows)).toString("base64"),
    scan: { status: "complete", processed: 1, total: 1 },
    warnings: [],
    ...extra,
  };
}

const probeLine = (fields) => `${JSON.stringify({ ok: true, installed: true, dir: "/r/.cache/herdr-insights/0123456789abcdef", node: "/usr/bin/node", version: "v22.23.1", ...fields })}\n`;

test("parseProbe reads the last JSON line and rejects garbage", () => {
  assert.equal(parseProbe(`motd banner\n${probeLine({ installed: false })}`).installed, false);
  assert.deepEqual(parseProbe('{"ok":false,"error":"node was not found on PATH"}\n'), {
    ok: false, installed: false, dir: null, node: null, version: null, error: "node was not found on PATH",
  });
  assert.throws(() => parseProbe(""));
  assert.throws(() => parseProbe("not json"));
  assert.throws(() => parseProbe('{"ok":true,"installed":true}'), /dir/);
});

test("parseRows validates the envelope and surfaces remote errors", () => {
  const good = envelope();
  assert.equal(parseRows(`${JSON.stringify(good)}\n`).rowCount, 0);
  assert.throws(() => parseRows(JSON.stringify({ kind: "insights-remote-rows", version: 1, error: "boom" })), /boom/);
  assert.throws(() => parseRows(JSON.stringify({ ...good, kind: "other" })));
  assert.throws(() => parseRows(JSON.stringify({ ...good, version: 2 })));
  assert.throws(() => parseRows(JSON.stringify({ ...good, rows: 5 })));
  assert.throws(() => parseRows(JSON.stringify({ ...good, rowCount: -1 })));
  assert.throws(() => parseRows(JSON.stringify({ ...good, scan: null })));
  assert.throws(() => parseRows("{"));
});

test("remote output is capped before parsing and encoded rows have their own limit", async () => {
  assert.throws(() => parseProbe(`bad JSON${" ".repeat(MAX_REMOTE_METADATA_BYTES)}`), /output exceeds the transfer limit/);
  assert.throws(() => parseRows(`bad JSON${" ".repeat(MAX_ROWS_ENVELOPE_BYTES)}`), /output exceeds the transfer limit/);
  const atLimit = "A".repeat(MAX_ROWS_CHARS);
  assert.equal(parseRows(JSON.stringify(envelope([], { rows: atLimit }))).rows.length, MAX_ROWS_CHARS);
  assert.throws(() => parseRows(JSON.stringify(envelope([], { rows: `${atLimit}A` }))), /Encoded usage rows exceed the transfer limit/);
  assert.throws(() => parseRows(JSON.stringify(envelope([], { rows: "🔴" }))), /not base64/);
  assert.throws(() => parseRows(JSON.stringify(envelope([], { rowCount: MAX_ROW_COUNT + 1 }))), /row limit/);
  assert.throws(() => parseRows(JSON.stringify(envelope([], { lastCompletedScanAt: "x".repeat(301) }))), /invalid usage payload/);
  const { exec } = fakeExec([{ code: 1, stderr: "e".repeat(MAX_REMOTE_METADATA_BYTES + 1) }]);
  await assert.rejects(syncMachine({ exec, bundle, timeZone: "UTC" }), /error output exceeds the transfer limit/);
});

test("remote output limits only the last non-empty stdout or stderr line", async () => {
  const preamble = `${"#".repeat(MAX_ROWS_ENVELOPE_BYTES)}\n`;
  assert.equal(parseProbe(`${preamble}${probeLine()}\r\n  \n`).ok, true);
  assert.equal(parseRows(`${preamble}${JSON.stringify(envelope())}\r\n  \n`).rowCount, 0);
  const { exec } = fakeExec([{ code: 1, stderr: `${preamble}  Error: disk full\r\n \n` }]);
  await assert.rejects(syncMachine({ exec, bundle, timeZone: "UTC" }), /disk full$/);
});

test("remote output rejects over-complex envelopes within the byte limit", () => {
  const crowded = Array(1000).fill({});
  const probe = probeLine({ extra: crowded });
  const rows = JSON.stringify(envelope([], { warnings: crowded }));
  assert.ok(Buffer.byteLength(probe) < MAX_REMOTE_METADATA_BYTES);
  assert.ok(Buffer.byteLength(rows) < MAX_ROWS_ENVELOPE_BYTES);
  assert.throws(() => parseProbe(probe), /JSON complexity limit/);
  assert.throws(() => parseRows(rows), /JSON complexity limit/);
  assert.throws(() => parseRows(`]${rows}`), /unbalanced structure/);
});

test("machineFileStem is filesystem-safe and injective on tricky names", () => {
  const names = ["box", "a/b", "a_2f_b", "x-0061", "a", "..", ".", "機器", "x-", "A"];
  const stems = names.map(machineFileStem);
  assert.equal(new Set(stems).size, names.length);
  for (const stem of stems) assert.match(stem, /^[A-Za-z0-9._-]+$/);
  assert.ok(!stems.includes(".") && !stems.includes(".."));
  assert.equal(machineFileStem("local-container"), "local-container");
  const folded = ["Box", "box", "BOX"].map((name) => machineFileStem(name).toLowerCase());
  assert.equal(new Set(folded).size, 3, "names differing only in case must not share a file on a case-insensitive disk");
});

test("parseRows keeps only counters from scan progress, never remote file paths", () => {
  const value = parseRows(JSON.stringify(envelope([], {
    scan: { status: "running", processed: 3, total: 9, live: { file: "/home/u/.codex/sessions/secret.jsonl", phase: "scan", processed: 3, total: 9, decodedBytes: 10 } },
    warnings: ["/home/u/.codex/sessions/x.jsonl: read failed", "second"],
    extra: "/home/u/.codex/sessions/other.jsonl",
  })));
  assert.equal(value.extra, undefined);
  assert.deepEqual(value.scan, { status: "running", processed: 3, total: 9, live: { phase: "scan", processed: 3, total: 9, decodedBytes: 10 } });
  assert.deepEqual(value.warnings, [], "warning text can name remote files, so only its count crosses");
  assert.equal(value.warningCount, 2);
});

test("install command keeps the payload in one bounded argument", () => {
  const command = installCommand("0123456789abcdef", "QUJD");
  assert.equal(command.command, "sh");
  assert.deepEqual(command.args.slice(-2), ["0123456789abcdef", "QUJD"]);
  assert.equal(probeCommand("0123456789abcdef").args.at(-1), "0123456789abcdef");
  assert.throws(() => installCommand("0123456789abcdef", "A".repeat(120000)), /too large/);
});

test("rows command accepts named timezones and rejects shell syntax", () => {
  const probe = { dir: "/remote/worker", node: "/usr/bin/node" };
  assert.ok(rowsCommand(probe, "Etc/GMT+5").args.includes("TZ=Etc/GMT+5"));
  for (const timeZone of [undefined, "", "../UTC", ":UTC", "UTC\n", "UTC other", "UTC;echo hi", "$(echo UTC)"]) {
    assert.throws(() => rowsCommand(probe, timeZone), /Invalid Insights timezone/);
  }
});

function fakeExec(responses) {
  const calls = [];
  const exec = async (command, args, options) => {
    calls.push({ command, args, options });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { code: 0, stderr: "", ...next };
  };
  return { exec, calls };
}

const bundle = async () => ({ hash: "0123456789abcdef", payload: "UEFZTE9BRA" });

test("syncMachine runs probe then rows when the bundle is installed", async () => {
  const { exec, calls } = fakeExec([{ stdout: probeLine() }, { stdout: JSON.stringify(envelope()) }]);
  const result = await syncMachine({ exec, bundle, timeZone: "America/Los_Angeles" });
  assert.equal(result.envelope.kind, "insights-remote-rows");
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].args.includes("UEFZTE9BRA"));
  assert.ok(calls[1].args.includes("/r/.cache/herdr-insights/0123456789abcdef/remote-entry.mjs"));
  assert.ok(calls[1].args.includes("TZ=America/Los_Angeles"));
  assert.ok(calls.every((call) => Number.isInteger(call.options?.timeout)));
});

test("syncMachine installs a missing bundle before fetching rows", async () => {
  const { exec, calls } = fakeExec([
    { stdout: probeLine({ installed: false }) },
    { stdout: probeLine() },
    { stdout: JSON.stringify(envelope()) },
  ]);
  await syncMachine({ exec, bundle, timeZone: "UTC" });
  assert.equal(calls.length, 3);
  assert.equal(calls[1].args.at(-1), "UEFZTE9BRA");
});

test("syncMachine reports unreachable machines, missing node, old node, and failed commands", async () => {
  await assert.rejects(syncMachine({ exec: fakeExec([new Error("machine unreachable")]).exec, bundle, timeZone: "UTC" }), /unreachable/);
  await assert.rejects(
    syncMachine({ exec: fakeExec([{ stdout: '{"ok":false,"error":"node was not found on PATH"}' }]).exec, bundle, timeZone: "UTC" }),
    /node was not found/,
  );
  await assert.rejects(
    syncMachine({ exec: fakeExec([{ stdout: '{"ok":false,"error":"Node 22.15+ is required (found v20.1.0)"}' }]).exec, bundle, timeZone: "UTC" }),
    /22\.15/,
  );
  await assert.rejects(
    syncMachine({ exec: fakeExec([{ stdout: probeLine() }, { code: 1, stdout: "", stderr: "trace\nError: disk full\n" }]).exec, bundle, timeZone: "UTC" }),
    /disk full/,
  );
  await assert.rejects(
    syncMachine({ exec: fakeExec([{ stdout: probeLine({ installed: false }) }, { stdout: probeLine({ installed: false }) }]).exec, bundle, timeZone: "UTC" }),
    /install/,
  );
});

function run(command, env) {
  // Run the real shell scripts with a fixture PATH instead of letting the
  // operator's login profiles choose a different Node for the fake remote.
  const args = command.command === "sh" && command.args[0] === "-lc"
    ? ["-c", ...command.args.slice(1)] : command.args;
  env = { ...env, PATH: [path.dirname(process.execPath), env.PATH].filter(Boolean).join(path.delimiter) };
  return new Promise((resolve, reject) => {
    execFile(command.command, args, { env, timeout: command.timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

async function loginEnv(home) {
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, ".profile"), 'export PATH="$INSIGHTS_TEST_NODE_DIR:$PATH"\n');
  return { ...process.env, HOME: home, TZ: "UTC", INSIGHTS_TEST_NODE_DIR: path.dirname(process.execPath) };
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

test("the remote worker flags a failed scan without disclosing its error path", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "insights-remote-failed-scan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    copyFile(path.join(modDir, "remote-entry.mjs"), path.join(root, "remote-entry.mjs")),
    copyFile(path.join(modDir, "remote.mjs"), path.join(root, "remote.mjs")),
    writeFile(path.join(root, "collector.mjs"), `
      export async function collectSnapshot() {
        return { rows: [], scan: { status: "partial", error: "Read failed at /private/transcript.jsonl" } };
      }
    `),
  ]);
  const result = await run({
    command: process.execPath,
    args: [path.join(root, "remote-entry.mjs"), "rows", "--home", root, "--store", path.join(root, "insights.json")],
    timeout: 5_000,
  }, { ...process.env, TZ: "UTC" });
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /\/private\/transcript/);
  assert.equal(parseRows(result.stdout).scan.failed, true);
});

test("the remote worker skips a snapshot too large to inflate locally", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "insights-remote-output-limit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    copyFile(path.join(modDir, "remote-entry.mjs"), path.join(root, "remote-entry.mjs")),
    copyFile(path.join(modDir, "remote.mjs"), path.join(root, "remote.mjs")),
    writeFile(path.join(root, "collector.mjs"), `
      import { MAX_ROW_COUNT, MAX_ROWS_BYTES } from "./remote.mjs";
      export async function collectSnapshot(_command, { home }) {
        // Each null character occupies six bytes in the serialized JSON.
        return { rows: home.endsWith("count")
          ? Array(MAX_ROW_COUNT + 1).fill(null)
          : ["\\u0000".repeat(Math.ceil(MAX_ROWS_BYTES / 6))] };
      }
    `),
  ]);
  for (const [mode, warning] of [["count", /row limit/], ["bytes", /inflated size limit/]]) {
    const result = await run({
      command: process.execPath,
      args: [path.join(root, "remote-entry.mjs"), "rows", "--home", path.join(root, mode), "--store", path.join(root, "insights.json")],
      timeout: 5_000,
    }, { ...process.env, TZ: "UTC" });
    assert.equal(result.code, 0, result.stderr);
    assert.throws(() => parseRows(result.stdout), warning);
  }
});

test("the remote worker counts warnings beyond the local display limit", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "insights-remote-warning-count-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessions = path.join(home, ".codex/sessions");
  const store = path.join(home, "insights.json");
  const config = normalizeConfig({
    sources: [{ id: "codex", label: "Codex", adapter: "codex", enabled: true, roots: [sessions] }],
  });
  await saveStore(store, emptyStore(config));
  await mkdir(sessions, { recursive: true });
  await Promise.all(Array.from({ length: 60 }, (_, index) =>
    writeFile(path.join(sessions, `bad-${index}.jsonl.zst`), "invalid compressed data")));
  const result = await run({
    command: process.execPath,
    args: [path.join(modDir, "remote-entry.mjs"), "rows", "--home", home, "--store", store],
    timeout: 10_000,
  }, { ...process.env, TZ: "UTC" });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(parseRows(result.stdout).warningCount, 60);
});

test("the installer skips a bundle whose inflated size exceeds the cap", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "insights-remote-install-limit-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const padded = gzipSync(Buffer.alloc(MAX_INSTALL_BYTES + 1, " ")).toString("base64");
  const result = await run(installCommand("0123456789abcdef", padded), await loginEnv(home));
  assert.equal(result.code, 0, result.stderr);
  const probe = parseProbe(result.stdout);
  assert.equal(probe.ok, false);
  assert.match(probe.error, /install failed: .*Buffer larger/);
  assert.equal(await exists(path.join(home, ".cache")), false);
});

test("end to end: install, collect, and merge on this machine through the shell commands", { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "insights-remote-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const session = path.join(home, ".codex/sessions/2026/03/03/rollout-modern.jsonl");
  await mkdir(path.dirname(session), { recursive: true });
  await copyFile(path.join(fixtures, "codex-modern.jsonl"), session);
  const env = await loginEnv(home);

  const bundled = await runPresenter(["bundle"]);
  assert.equal(bundled.exitCode, 0, bundled.stderr);
  const { hash, payload } = JSON.parse(bundled.stdout);

  const firstProbe = parseProbe((await run(probeCommand(hash), env)).stdout);
  assert.equal(firstProbe.ok, true);
  assert.equal(firstProbe.installed, false);

  const tampered = gzipSync(JSON.stringify({ files: { "collector.mjs": "export {}" } })).toString("base64");
  const rejected = parseProbe((await run(installCommand(hash, tampered), env)).stdout);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /hash mismatch/);
  const cacheBase = path.join(home, ".cache/herdr-insights");
  assert.equal(await exists(path.join(cacheBase, hash)), false);

  const installed = parseProbe((await run(installCommand(hash, payload), env)).stdout);
  assert.equal(installed.installed, true);
  assert.equal(installed.dir, path.join(cacheBase, hash));
  const again = parseProbe((await run(installCommand(hash, payload), env)).stdout);
  assert.equal(again.installed, true);
  assert.deepEqual((await readdir(cacheBase)).filter((name) => name.includes(".tmp-")), []);

  const rowsResult = await run(rowsCommand(installed, "America/Los_Angeles"), env);
  assert.equal(rowsResult.code, 0, rowsResult.stderr);
  const remote = parseRows(rowsResult.stdout);
  assert.ok(remote.rowCount > 0);
  const days = (envelope) => [...new Set(JSON.parse(gunzipSync(Buffer.from(envelope.rows, "base64"))).map((row) => row.day))];
  assert.deepEqual(days(remote), ["2026-03-02"]);
  const utcResult = await run(rowsCommand(installed, "UTC"), env);
  assert.equal(utcResult.code, 0, utcResult.stderr);
  assert.deepEqual(days(parseRows(utcResult.stdout)), ["2026-03-03"]);
  assert.deepEqual(JSON.parse(rowsResult.stdout.trim().split("\n").at(-1)).warnings, [], "the remote prints no warning text");

  const machinesDir = path.join(root, "machines");
  await mkdir(machinesDir);
  const fetchedAt = "2026-11-13T01:00:00.000Z";
  await writeFile(path.join(machinesDir, `${machineFileStem("box")}.rows.json`), rowsFileText({ machine: "box", envelope: remote, fetchedAt }));
  await writeFile(path.join(machinesDir, `${machineFileStem("box")}.state.json`), stateFileText({ machine: "box", attemptedAt: fetchedAt, error: null }));
  const { records, warnings } = await loadMachineRecords(machinesDir);
  assert.deepEqual(warnings, []);
  const merged = mergeSnapshots({ config: {}, rows: [] }, records);

  const dashboard = deriveDashboard(merged, { today: "2026-11-13" });
  assert.equal(dashboard.lifetime.total, 180);
  assert.equal(dashboard.lifetime.messages, 2);
});

test("a refreshed Codex machine replaces its draft overcount in the same timezone store", { timeout: 120_000 }, async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "insights-remote-codex-v9-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const dir = path.join(home, ".codex", "sessions");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "rollout-offset.jsonl");
  const source = await readFile(path.join(fixtures, "codex-offset-echo.jsonl"), "utf8");
  await writeFile(file, source);
  const store = emptyStore();
  const entry = newFileEntry(store, { sourceId: "codex", adapter: "codex", path: file, size: 1, mtimeMs: 0 });
  entry.state.codexParserVersion = 16;
  const session = `codex:${JSON.parse(source.split("\n")[0]).payload.id}`;
  for (const [i, input] of [100, 200, 300, 200, 300].entries()) {
    addUsage(store, entry, { day: "2026-11-01", session, harness: "codex", provider: "unknown", model: "m", project: "/tmp/p" },
      { input, output: input / 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, dedupKeyFor("codex", session, i));
  }
  const storePath = path.join(home, ".cache", "herdr-insights", "store", timeZoneStoreKey("UTC"), "insights.json");
  await saveStore(storePath, store);
  const machinesDir = path.join(root, "machines");
  await mkdir(machinesDir);
  const rowsPath = path.join(machinesDir, "box.rows.json");
  const fetchedAt = "2026-11-13T01:00:00.000Z";
  const dashboardTotal = async () => {
    const { records } = await loadMachineRecords(machinesDir);
    const snapshot = mergeSnapshots({ config: {}, rows: [] }, records);
    return deriveDashboard(snapshot, { today: "2026-11-13", filters: { machine: "box" } }).lifetime.total;
  };
  await writeFile(rowsPath, rowsFileText({ machine: "box", envelope: envelope(snapshotRows(store)), fetchedAt }));
  assert.equal(await dashboardTotal(), 1210);

  const env = { ...process.env, HOME: home, TZ: "UTC" };
  const bundle = await buildRemoteBundle(modDir);
  const { envelope: corrected } = await syncMachine({
    bundle: async () => bundle,
    exec: (command, args, { timeout }) => run({ command, args, timeout }, env),
    timeZone: "UTC",
  });
  assert.equal(corrected.scan.status, "complete");
  const rows = JSON.parse(gunzipSync(Buffer.from(corrected.rows, "base64")));
  assert.deepEqual(rows.map((row) => [row.tokens.input, row.tokens.output, row.messages]), [[600, 60, 3]]);
  await writeFile(rowsPath, rowsFileText({ machine: "box", envelope: corrected, fetchedAt }));
  assert.equal(await dashboardTotal(), 660);
});

test("loadMachineRecords skips rows that inflate past the size cap", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "insights-machines-cap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [machine, size] of [["big", MAX_ROWS_BYTES + 1], ["fits", MAX_ROWS_BYTES]]) {
    // An empty list padded with whitespace: valid rows of an exact inflated size.
    const json = Buffer.alloc(size, " ");
    json.write("[]");
    const padded = envelope([], { rows: gzipSync(json).toString("base64") });
    await writeFile(path.join(dir, `${machine}.rows.json`), rowsFileText({ machine, envelope: padded, fetchedAt: "2026-11-13T01:00:00.000Z" }));
  }

  const { records, warnings } = await loadMachineRecords(dir);
  assert.deepEqual(records.map((record) => record.machine), ["fits"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^big\.rows\.json: .*skipped\.$/);
});

test("loadMachineRecords skips oversized file and encoded row inputs independently", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "insights-machines-input-cap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, limit] of [["large.rows.json", MAX_ROWS_ENVELOPE_BYTES], ["large.state.json", MAX_REMOTE_METADATA_BYTES]]) {
    const file = path.join(dir, name);
    await writeFile(file, "{");
    await truncate(file, limit + 1);
  }
  await writeFile(path.join(dir, "encoded.rows.json"), rowsFileText({
    machine: "encoded", envelope: envelope([], { rows: "A".repeat(MAX_ROWS_CHARS + 1) }),
  }));
  const { records, warnings } = await loadMachineRecords(dir);
  assert.deepEqual(records, []);
  assert.deepEqual(warnings, [
    "encoded.rows.json: Encoded usage rows exceed the transfer limit; skipped.",
    `large.rows.json: file exceeds the ${MAX_ROWS_ENVELOPE_BYTES}-byte limit; skipped.`,
    `large.state.json: file exceeds the ${MAX_REMOTE_METADATA_BYTES}-byte limit; skipped.`,
  ]);
});

test("loadMachineRecords rejects over-complex rows and state envelopes within the byte limit", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "insights-machines-envelope-cap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const extra = Array(1000).fill({});
  const rows = rowsFileText({ machine: "box", envelope: envelope([], { extra }) });
  const state = JSON.stringify({ ...JSON.parse(stateFileText({ machine: "box" })), extra });
  assert.ok(Buffer.byteLength(rows) < MAX_ROWS_ENVELOPE_BYTES);
  assert.ok(Buffer.byteLength(state) < MAX_REMOTE_METADATA_BYTES);
  await writeFile(path.join(dir, "box.rows.json"), rows);
  await writeFile(path.join(dir, "box.state.json"), state);
  const { records, warnings } = await loadMachineRecords(dir);
  assert.deepEqual(records, []);
  assert.deepEqual(warnings, [
    "box.rows.json: payload exceeds the JSON complexity limit; skipped.",
    "box.state.json: payload exceeds the JSON complexity limit; skipped.",
  ]);
});

for (const type of ["directory", "FIFO"]) {
  test(`loadMachineRecords skips an enabled machine's ${type} without blocking`, {
    skip: type === "FIFO" && process.platform === "win32",
  }, async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "insights-machines-special-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "box.rows.json");
    if (type === "directory") await mkdir(file);
    else assert.equal((await run({ command: "mkfifo", args: [file], timeout: 5_000 }, process.env)).code, 0);
    const script = `
      import { loadMachineRecords } from ${JSON.stringify(new URL("../../herdr-insights/mods/insights/core/machines.mjs", import.meta.url).href)};
      console.log(JSON.stringify(await loadMachineRecords(process.argv[1])));
    `;
    const result = await run({ command: process.execPath, args: ["--input-type=module", "-e", script, dir], timeout: 5_000 }, process.env);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      records: [],
      warnings: ["box.rows.json: not a regular file; skipped."],
    });
  });
}

test("loadMachineRecords limits the structure of inflated JSON before parsing", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "insights-machines-structure-cap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixtures = {
    count: `[${"{},".repeat(MAX_ROW_COUNT)}{}]`,
    dense: `[[${"0,".repeat(21 * MAX_ROW_COUNT)}0]]`,
    nested: `${"[".repeat(32)}0${"]".repeat(32)}`,
    quoted: JSON.stringify([{ project: 'a [{]}\\"\\\\'.repeat(64) }]),
  };
  for (const [machine, json] of Object.entries(fixtures)) {
    await writeFile(path.join(dir, `${machine}.rows.json`), rowsFileText({
      machine, envelope: envelope([], { rows: gzipSync(json).toString("base64") }),
    }));
  }
  const { records, warnings } = await loadMachineRecords(dir);
  assert.deepEqual(records.map(({ machine }) => machine), ["quoted"]);
  assert.deepEqual(warnings, [
    "count.rows.json: usage rows exceed the row limit; skipped.",
    "dense.rows.json: payload exceeds the JSON complexity limit; skipped.",
    "nested.rows.json: payload exceeds the JSON complexity limit; skipped.",
  ]);
});

test("loadMachineRecords never reads a disabled machine's files", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "insights-machines-off-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Reading a directory fails with a warning, so no warning means no read.
  const disabled = ["off", "Build Box"];
  for (const machine of disabled) {
    await mkdir(path.join(dir, `${machineFileStem(machine)}.rows.json`));
    await mkdir(path.join(dir, `${machineFileStem(machine)}.state.json`));
  }

  await writeFile(path.join(dir, "mismatched.rows.json"), rowsFileText({
    machine: "off", envelope: envelope([], { rows: "not a gzip payload" }),
  }));
  assert.deepEqual(await loadMachineRecords(dir, { disabled }), { records: [], warnings: [] });
});
