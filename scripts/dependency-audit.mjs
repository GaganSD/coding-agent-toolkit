import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { isMain } from "./lib.mjs";
import { packages } from "./packages.mjs";

const severityRank = new Map([["high", 1], ["critical", 2]]);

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
  return report.vulnerabilities.map(({ id, name, version, severity, from }) => {
    if ([id, name, version].some(value => typeof value !== "string" || !value) || !severityRank.has(severity)
        || !Array.isArray(from) || from.length < 2 || from.at(-1) !== `${name}@${version}`) {
      throw new Error("Snyk returned an invalid advisory");
    }
    const path = from.slice(1).map(packageName);
    return { id, version, severity, path };
  });
}

export function classifyAdvisories(current, baseline) {
  // Track the advisory, vulnerable version, and package path. An unrelated
  // version bump along that path does not reintroduce the same risk.
  const key = ({ id, version, path }) => JSON.stringify([id, version, path]);
  const previous = new Map();
  for (const finding of baseline) {
    const fingerprint = key(finding);
    previous.set(fingerprint, Math.max(previous.get(fingerprint) ?? 0, severityRank.get(finding.severity)));
  }
  const introduced = [], inherited = [];
  for (const finding of current) {
    const group = (previous.get(key(finding)) ?? 0) >= severityRank.get(finding.severity) ? inherited : introduced;
    group.push(finding);
  }
  return { introduced, inherited };
}

async function scan(cwd, dev) {
  for (let attempt = 1; ; attempt++) {
    const result = spawnSync("snyk", ["test", "--severity-threshold=high", "--ignore-policy", "--json", ...(dev ? ["--dev"] : [])],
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
    return await scan(dir, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function report(title, findings) {
  const lines = findings.map(({ id, version, severity, path }) =>
    `${id} (${severity}): ${[...path.slice(0, -1), `${path.at(-1)}@${version}`].join(" → ")}`);
  console.log([`${title}: ${lines.length}`, ...lines.map(line => `  ${JSON.stringify(line)}`)].join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**${title}: ${lines.length}**\n\n`
      + (lines.length ? lines.map(line => `    ${line.replace(/[\r\n]/g, " ")}\n`).join("") + "\n" : ""));
  }
}

async function main(pkg, base) {
  if (!Object.hasOwn(packages, pkg)) throw new Error("Expected a known package directory");
  if (base && !/^[a-f0-9]{40}$/.test(base)) throw new Error("Expected a full baseline SHA");
  const cwd = resolve(pkg);
  const production = await scan(cwd, false);
  report("Production advisories", production);
  if (production.length) return false;
  const current = await scan(cwd, true);
  const baseline = base && current.length ? await baselineAdvisories(pkg, base, cwd, current) : [];
  const { introduced, inherited } = classifyAdvisories(current, baseline);
  report("Inherited development advisories (non-blocking)", inherited);
  report(base ? "New or worsened development advisories" : "Development advisories (full scan)", introduced);
  return introduced.length === 0;
}

if (isMain(import.meta.url)) {
  try {
    if (!await main(...process.argv.slice(2))) process.exitCode = 1;
  } catch (error) {
    console.error(error);
    process.exitCode = 2;
  }
}
