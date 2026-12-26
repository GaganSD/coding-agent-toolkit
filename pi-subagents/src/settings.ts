import { closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { BOUNDS, parseConfig } from "./config.ts";
import type { Config } from "./types.ts";

export type SettingKey = "maxConcurrent" | "maxRuns" | "timeoutMs";
export const SETTING_KEYS: readonly SettingKey[] = ["maxConcurrent", "maxRuns", "timeoutMs"];
export type SettingsState = { values: Config; overrides: ReadonlySet<SettingKey> };

export function loadSubagentSettings(cwd: string, agentDir: string, projectTrusted: boolean): SettingsState {
  const manager = SettingsManager.create(cwd, agentDir, { projectTrusted });
  const errors = manager.drainErrors();
  if (errors.length) throw new Error(`Invalid Pi settings: ${errors.map(error => error.error.message).join("; ")}`);
  const global = manager.getGlobalSettings() as unknown as Record<string, unknown>;
  const project = manager.getProjectSettings() as unknown as Record<string, unknown>;
  const values = parseConfig(global.minimalSubagents);
  const overrides = new Set<SettingKey>();
  const projectSub = project.minimalSubagents;
  if (projectSub && typeof projectSub === "object" && !Array.isArray(projectSub)) {
    for (const key of SETTING_KEYS) if ((projectSub as Record<string, unknown>)[key] !== undefined) overrides.add(key);
  }
  return { values, overrides };
}

function errno(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

const MAX_SYMLINK_HOPS = 40;

/** Resolve a settings.json symlink chain to the final file, keeping every link intact. */
function settingsTarget(link: string): string {
  let current = path.resolve(link);
  const seen = new Set<string>();
  for (let hop = 0; ; hop++) {
    let info;
    try { info = lstatSync(current); }
    catch (error) {
      if (errno(error) === "ENOENT") return current;
      throw error;
    }
    if (!info.isSymbolicLink()) {
      try { return realpathSync(current); }
      catch (error) { if (errno(error) === "ENOENT") return current; throw error; }
    }
    if (seen.has(current) || hop >= MAX_SYMLINK_HOPS) throw new Error("settings.json symlink loop or chain too deep");
    seen.add(current);
    current = path.resolve(path.dirname(current), readlinkSync(current));
  }
}

export function saveGlobalSetting(agentDir: string, key: SettingKey, value: number): void {
  const [min, max] = BOUNDS[key];
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`minimalSubagents.${key} must be an integer between ${min} and ${max}`);
  }
  const target = settingsTarget(path.join(agentDir, "settings.json"));
  let raw: string | undefined;
  let mode: number | undefined;
  try {
    const info = statSync(target);
    mode = info.mode & 0o777;
    raw = readFileSync(target, "utf8");
  } catch (error) {
    if (errno(error) !== "ENOENT") throw error;
  }
  let root: Record<string, unknown> = {};
  if (raw !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw.replace(/^\uFEFF/, "")); }
    catch { throw new Error("settings.json is not valid JSON; nothing was written."); }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("settings.json must contain a JSON object; nothing was written.");
    }
    root = parsed as Record<string, unknown>;
  }
  const existing = root.minimalSubagents;
  if (existing !== undefined && (existing === null || typeof existing !== "object" || Array.isArray(existing))) {
    throw new Error("minimalSubagents in settings.json must be a JSON object; nothing was written.");
  }
  root = { ...root, minimalSubagents: { ...(existing as Record<string, unknown> | undefined), [key]: value } };
  const contents = JSON.stringify(root, null, 2) + "\n";
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, "wx", 0o666);
    try {
      if (mode !== undefined) fchmodSync(fd, mode);
      writeFileSync(fd, contents, "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, target);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Already renamed or never created. */ }
    throw error;
  }
}
