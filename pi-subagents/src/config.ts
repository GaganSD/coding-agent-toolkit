import type { Config } from "./types.ts";
import { keys, object } from "./validation.ts";

export const MAX_RESUMES = 3;
export const DEFAULT_CONFIG: Readonly<Config> = Object.freeze({
  maxConcurrent: 4, maxRuns: 32, timeoutMs: 1800000,
});
// Accept the retired history limit without rewriting anyone's settings.
export const BOUNDS = { maxConcurrent: [1, 4], maxRuns: [1, 256], timeoutMs: [1000, 21600000], historyLimit: [1, 200] } as const;
export function parseConfig(value: unknown): Config {
  if (value === undefined) return { ...DEFAULT_CONFIG };
  const source = object(value, "minimalSubagents");
  const result = { ...DEFAULT_CONFIG };
  keys(source, Object.keys(BOUNDS), "minimalSubagents");
  for (const key of Object.keys(BOUNDS) as (keyof typeof BOUNDS)[]) {
    const value = source[key];
    if (value === undefined) continue;
    const [min, max] = BOUNDS[key];
    if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
      throw new Error(`minimalSubagents.${key} must be an integer between ${min} and ${max}`);
    }
    if (key !== "historyLimit") result[key] = value as number;
  }
  return result;
}
