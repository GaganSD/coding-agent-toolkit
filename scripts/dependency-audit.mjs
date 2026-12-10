import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { isMain } from "./lib.mjs";
import { packages } from "./packages.mjs";

const severityRank = new Map([["high", 1], ["critical", 2]]);
// The Pi host and its pinned dependencies ship from Pi, not from this repo.
const hostScope = "@earendil-works/";

function packageName(entry) {
  const versionAt = typeof entry === "string" ? entry.lastIndexOf("@") : -1;
  if (versionAt < 1 || versionAt === entry.length - 1) throw new Error("Snyk returned an invalid dependency path");
  return entry.slice(0, versionAt);
}

export function parseScan(status, stdout) {
  if (status !== 0 && status !== 1) throw new Error(`Snyk did not complete (exit ${status})`);
  const report = JSON.parse(stdout);
  if (report?.error || report?.ok !== (status === 0) || !Array.isArray(report.vulnerabilities)
      || (report.vulnerabilities.length > 0) !== (status === 1)) {
    throw new Error("Unexpected Snyk dependency report");
  }
  return report.vulnerabilities.map(({ id, name, version, severity, from, fixedIn = [] }) => {
    if ([id, name, version].some(value => typeof value !== "string" || !value) || !severityRank.has(severity)
        || !Array.isArray(from) || from.length < 2 || from.at(-1) !== `${name}@${version}`
        || !Array.isArray(fixedIn)) {
      throw new Error("Snyk returned an invalid advisory");
    }
    const path = from.slice(1).map(packageName);
    return { id, version, severity, path, fixable: fixedIn.length > 0 };
  });
}

// A finding blocks only when this repo can act on it: it is not pulled in by
// the Pi host, and either this change introduced it (compared with `baseline`)
// or, on a scan without a baseline, a fixed version is published.
export function classifyAdvisories(current, baseline) {
  // Track the advisory, vulnerable version, and package path. An unrelated
  // version bump along that path does not reintroduce the same risk.
  const key = ({ id, version, path }) => JSON.stringify([id, version, path]);
  const previous = new Map();
  for (const finding of baseline ?? []) {
    const fingerprint = key(finding);
    previous.set(fingerprint, Math.max(previous.get(fingerprint) ?? 0, severityRank.get(finding.severity)));
  }
  const blocking = [], host = [], known = [];
  for (const finding of current) {
    if (finding.path.some(name => name.startsWith(hostScope))) host.push(finding);
    else if (baseline ? (previous.get(key(finding)) ?? 0) < severityRank.get(finding.severity) : finding.fixable) {
      blocking.push(finding);
    } else known.push(finding);
  }
  return { blocking, host, known };
}

async function scan(cwd) {
  for (let attempt = 1; ; attempt++) {
    const result = spawnSync("snyk", ["test", "--severity-threshold=high", "--ignore-policy", "--json", "--dev"],
      { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.status !== 2 || attempt === 5) return parseScan(result.status, result.stdout);
    console.warn(`Snyk transient failure (exit 2); retry ${attempt}/5`);
    await setTimeout(20_000);
  }
}

async function baselineAdvisories(pkg, sha, cwd, current) {
  const git = (...args) => execFileSync("git", args, { maxBuffer: 16 * 1024 * 1024 });
  const files = ["package.json", "package-lock.json"];
  const baseFiles = files.map(file => {
    const path = `${pkg}/${file}`;
    return git("ls-tree", sha, "--", path).length ? git("show", `${sha}:${path}`) : undefined;
  });
  if (baseFiles.every(content => content === undefined)) return []; // A new package.
  if (baseFiles.some(content => content === undefined)) throw new Error(`Incomplete dependency manifest at ${sha}`);
  if (files.every((file, i) => readFileSync(join(cwd, file)).equals(baseFiles[i]))) {
    return current; // Same dependency inputs, already scanned above.
  }
  const dir = mkdtempSync(join(tmpdir(), "snyk-baseline-"));
  try {
    for (const [i, file] of files.entries()) writeFileSync(join(dir, file), baseFiles[i]);
    execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, stdio: "inherit" });
    return await scan(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function report(title, findings, warn) {
  const lines = findings.map(({ id, version, severity, path }) =>
    `${id} (${severity}): ${[...path.slice(0, -1), `${path.at(-1)}@${version}`].join(" → ")}`);
  console.log([`${title}: ${lines.length}`, ...lines.map(line => `  ${JSON.stringify(line)}`)].join("\n"));
  // Non-blocking findings stay visible as annotations on the run.
  if (warn) for (const line of lines) console.log(`::warning title=${title}::${line.replace(/[\r\n%]/g, " ")}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**${title}: ${lines.length}**\n\n`
      + (lines.length ? lines.map(line => `    ${line.replace(/[\r\n]/g, " ")}\n`).join("") + "\n" : ""));
  }
}

async function main(pkg, base) {
  if (!Object.hasOwn(packages, pkg)) throw new Error("Expected a known package directory");
  if (base && !/^[a-f0-9]{40}$/.test(base)) throw new Error("Expected a full baseline SHA");
  const cwd = resolve(pkg);
  // `--dev` covers production and development dependencies in one scan.
  const current = await scan(cwd);
  const needsBaseline = base && current.some(({ path }) => !path.some(name => name.startsWith(hostScope)));
  const baseline = needsBaseline ? await baselineAdvisories(pkg, base, cwd, current) : base ? [] : undefined;
  const { blocking, host, known } = classifyAdvisories(current, baseline);
  report("Pi host advisories (non-blocking, fixed upstream)", host, true);
  report(base ? "Inherited advisories (non-blocking)" : "Advisories without a published fix (non-blocking)", known, true);
  report(base ? "New or worsened advisories" : "Fixable advisories", blocking, false);
  return blocking.length === 0;
}

if (isMain(import.meta.url)) {
  try {
    if (!await main(...process.argv.slice(2))) process.exitCode = 1;
  } catch (error) {
    console.error(error);
    process.exitCode = 2;
  }
}
