// Mac-side storage for remote machines: builds the worker bundle that
// remote.mjs installs, and turns the files main.js saved after each fetch
// into merge.mjs records. Saved files are untrusted; a bad one is skipped.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { REMOTE_RECORD_VERSION } from "../merge.mjs";
import {
  checkEncodedRows, checkJsonStructure, ENVELOPE_STRUCTURE_LIMITS, machineFileStem, MAX_REMOTE_METADATA_BYTES,
  MAX_REMOTE_SETTINGS_BYTES, MAX_ROWS_BYTES, MAX_ROWS_ENVELOPE_BYTES, REMOTE_DISABLED_EXIT_CODE, ROWS_STRUCTURE_LIMITS,
} from "../remote.mjs";
import { isPlainObject, toNonNegInt, withStoreLock } from "./util.mjs";

const BUNDLE_ROOT_FILES = ["collector.mjs", "indexer.mjs", "remote-entry.mjs", "remote.mjs"];

async function bundleFiles(modDir) {
  // This module stays behind: it is Mac-only and imports ../merge.mjs.
  const core = (await readdir(path.join(modDir, "core")))
    .filter((name) => name.endsWith(".mjs") && name !== "machines.mjs")
    .map((name) => `core/${name}`);
  const files = {};
  for (const relative of [...BUNDLE_ROOT_FILES, ...core].sort()) {
    files[relative] = await readFile(path.join(modDir, relative), "utf8");
  }
  return files;
}

// Must match the digest in remote.mjs INSTALL_SCRIPT.
function bundleHash(files) {
  const keys = Object.keys(files).sort();
  return createHash("sha256").update(JSON.stringify(keys.map((key) => [key, files[key]]))).digest("hex").slice(0, 16);
}

export async function buildRemoteBundle(modDir) {
  const files = await bundleFiles(modDir);
  return { hash: bundleHash(files), payload: gzipSync(JSON.stringify({ files })).toString("base64") };
}

export async function readRemoteSettings(file) {
  return JSON.parse(await readBoundedFile(file, MAX_REMOTE_SETTINGS_BYTES));
}

export function disabledMachineNames(settings) {
  return Array.isArray(settings?.disabled) ? settings.disabled.filter((name) => typeof name === "string") : [];
}

async function savedMachineSettings(file) {
  try {
    return await readRemoteSettings(file);
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

export function applyMachineSettings(saved, { writer, changes }) {
  const disabled = new Set(disabledMachineNames(saved));
  const orders = new Map(saved?.writer === writer && Array.isArray(saved.orders) ? saved.orders : []);
  for (const { name, enabled, order } of changes) {
    if ((orders.get(name) ?? 0) >= order) continue;
    if (enabled) disabled.delete(name);
    else disabled.add(name);
    orders.set(name, order);
  }
  return { disabled: [...disabled].sort(), writer, orders: [...orders] };
}

export async function publishRemoteFile(staged, destination, kind) {
  const settingsPath = kind === "settings" ? destination : path.resolve(path.dirname(destination), "../../remote.json");
  try {
    return await withStoreLock(settingsPath, async () => {
      const saved = await savedMachineSettings(settingsPath);
      if (kind === "settings") {
        const settings = applyMachineSettings(saved, await readRemoteSettings(staged));
        const text = `${JSON.stringify(settings, null, 2)}\n`;
        if (Buffer.byteLength(text) > MAX_REMOTE_SETTINGS_BYTES) throw new Error("Remote settings exceed the size limit.");
        await writeFile(staged, text);
        await rename(staged, destination);
        return settings.disabled;
      }
      const name = path.basename(destination);
      const fileKind = machineFileKind(name);
      if (!fileKind) throw new Error("Unexpected remote machine filename.");
      const disabled = disabledMachineNames(saved);
      const stem = name.slice(0, -`.${fileKind}.json`.length);
      if (disabled.some((machine) => machineFileStem(machine) === stem)
          || !await readMachineFile(staged, fileKind, new Set(disabled))) {
        throw Object.assign(new Error("The machine is disabled."), { exitCode: REMOTE_DISABLED_EXIT_CODE });
      }
      await rename(staged, destination);
      return null;
    });
  } catch (error) {
    await unlink(staged).catch(() => {});
    throw error;
  }
}

const KINDS = {
  rows: "insights-remote-machine-rows",
  state: "insights-remote-machine-state",
};

function machineFileKind(name) {
  return name.endsWith(".rows.json") ? "rows" : name.endsWith(".state.json") ? "state" : null;
}

async function readBoundedFile(file, limit) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    if (info.size > limit) throw new Error(`file exceeds the ${limit}-byte limit`);
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) return buffer.toString("utf8", 0, offset);
      offset += bytesRead;
    }
    throw new Error("file grew during read");
  } finally {
    await handle.close();
  }
}

function parseFile(text, kind, skip) {
  checkJsonStructure(text, ENVELOPE_STRUCTURE_LIMITS);
  const value = JSON.parse(text);
  if (!isPlainObject(value) || value.version !== 1 || value.kind !== KINDS[kind] || typeof value.machine !== "string" || !value.machine) {
    throw new Error("unexpected contents");
  }
  if (skip.has(value.machine)) return null;
  if (kind === "rows") {
    const envelope = value.envelope;
    if (!isPlainObject(envelope)) throw new Error("missing usage rows");
    checkEncodedRows(envelope.rows);
    const json = gunzipSync(Buffer.from(envelope.rows, "base64"), { maxOutputLength: MAX_ROWS_BYTES }).toString("utf8");
    checkJsonStructure(json, ROWS_STRUCTURE_LIMITS);
    const rows = JSON.parse(json);
    if (!Array.isArray(rows)) throw new Error("usage rows are not a list");
    return {
      machine: value.machine,
      fetchedAt: typeof value.fetchedAt === "string" ? value.fetchedAt : null,
      snapshot: {
        rows,
        lastCompletedScanAt: typeof envelope.lastCompletedScanAt === "string" ? envelope.lastCompletedScanAt : null,
        scan: isPlainObject(envelope.scan) ? envelope.scan : null,
        warningCount: toNonNegInt(envelope.warningCount),
      },
    };
  }
  return {
    machine: value.machine,
    attemptedAt: typeof value.attemptedAt === "string" ? value.attemptedAt : null,
    error: typeof value.error === "string" && value.error ? value.error : null,
  };
}

async function readMachineFile(file, kind, skip) {
  const limit = kind === "rows" ? MAX_ROWS_ENVELOPE_BYTES : MAX_REMOTE_METADATA_BYTES;
  return parseFile(await readBoundedFile(file, limit), kind, skip);
}

export async function loadMachineRecords(dir, { disabled = [] } = {}) {
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error?.code === "ENOENT") return { records: [], warnings: [] };
    throw error;
  }
  const skip = new Set(disabled);
  const skipStems = new Set(disabled.map(machineFileStem));
  const byMachine = new Map();
  const warnings = [];
  for (const name of names.sort()) {
    const kind = machineFileKind(name);
    if (!kind || skipStems.has(name.slice(0, -`.${kind}.json`.length))) continue;
    let parsed;
    try {
      parsed = await readMachineFile(path.join(dir, name), kind, skip);
    } catch (error) {
      warnings.push(`${name}: ${error?.message ?? error}; skipped.`);
      continue;
    }
    if (!parsed) continue;
    const entry = byMachine.get(parsed.machine) ?? { machine: parsed.machine };
    Object.assign(entry, parsed);
    byMachine.set(parsed.machine, entry);
  }
  const records = [...byMachine.values()].map((entry) => ({
    version: REMOTE_RECORD_VERSION,
    machine: entry.machine,
    fetchedAt: entry.fetchedAt ?? null,
    attemptedAt: entry.attemptedAt ?? null,
    // Readers can see newly published rows before the corresponding state file.
    error: Date.parse(entry.fetchedAt) > Date.parse(entry.attemptedAt) ? null : entry.error ?? null,
    snapshot: entry.snapshot ?? null,
  }));
  return { records, warnings };
}
