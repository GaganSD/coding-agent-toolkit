import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PACKAGE_ROOT,
  RUNTIME_NAME,
  assertNoSymlinkComponents,
  assertSupportedNodeVersion,
  collectSourceFiles,
  createRuntimeFile,
  dataDir,
  ensureDirectory,
  expandHome,
  herdrFailure,
  lstatOrNull,
  localPath,
  manifestPath,
  modDir,
  readKeysRecord,
  readManifest,
  relayHerdrOutput,
  removeKeysRecord,
  resolveAppHome,
  runHerdr,
  sha256,
  writeFileAtomic,
  writeKeysRecord,
  writeManifest,
  withInstallerLock,
} from "./lib.mjs";

import {
  applyToolbar,
  clearStaleToolbarRecord,
  prepareStaleToolbarCleanup,
  prepareToolbar,
} from "./toolbar.mjs";

function usage() {
  return `Insights local installer

Usage:
  npm run install:local -- [options]
  node scripts/install.mjs [options]

Options:
  --open                Open an Insights tab after installation (optional)
  --toolbar             Add an Insights button beside the tab bar by cloning the selected layout (opt-in)
  --force               Replace owned files edited locally (never unowned files or links)
  --source <folder>     Source package folder containing mods/insights (development)
  --app-home <folder>   Herdr app home (default: $HERDR_APP_HOME or ~/.config/herdr-app)
  -h, --help            Show this help

By default the installer copies mods/insights and adds missing suggested key
bindings from keys.json without replacing any key already in use. It leaves
layouts untouched; open Insights from the command palette (search "Insights").
With --toolbar it also creates or keeps a personal layout with an Insights
button beside the original tabs mod. It never edits shipped layouts/mods,
terminals, existing key bindings, or insights.json. It generates
mods/insights/runtime.json with the absolute Node executable used for
installation. It does not publish or use the network.
`;
}

function parseArgs(argv) {
  const options = {
    appHome: null,
    force: false,
    help: false,
    open: false,
    source: null,
    toolbar: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument === "--open") {
      options.open = true;
      continue;
    }
    if (argument === "--force") {
      options.force = true;
      continue;
    }
    if (argument === "--toolbar") {
      options.toolbar = true;
      continue;
    }
    if (argument === "--source") {
      const value = argv[index + 1];
      if (!value) throw new Error("--source needs a folder.");
      options.source = value;
      index += 1;
      continue;
    }
    if (argument.startsWith("--source=")) {
      const value = argument.slice("--source=".length);
      if (!value) throw new Error("--source needs a folder.");
      options.source = value;
      continue;
    }
    if (argument === "--app-home") {
      const value = argv[index + 1];
      if (!value) throw new Error("--app-home needs a folder.");
      options.appHome = value;
      index += 1;
      continue;
    }
    if (argument.startsWith("--app-home=")) {
      const value = argument.slice("--app-home=".length);
      if (!value) throw new Error("--app-home needs a folder.");
      options.appHome = value;
      continue;
    }
    throw new Error(`Unknown option: ${argument}`);
  }

  return options;
}

async function addParentIssues(targetDirectory, target, issues) {
  const relative = path.relative(targetDirectory, target);
  const parts = relative.split(path.sep).slice(0, -1);
  let current = targetDirectory;

  for (const part of parts) {
    current = path.join(current, part);
    const stat = await lstatOrNull(current);
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      issues.push(`Refusing a symbolic-link target directory: ${current}`);
      return;
    }
    if (!stat.isDirectory()) {
      issues.push(`A parent of a target file is not a directory: ${current}`);
      return;
    }
  }
}

async function collectInstallSource(sourceRoot) {
  const source = await collectSourceFiles(sourceRoot);
  source.files = source.files.filter((file) => file.relative !== RUNTIME_NAME);
  source.files.push(createRuntimeFile());
  source.files.sort((left, right) => left.relative.localeCompare(right.relative));
  return source;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const KEY_SECTION_RE = /^(?:global|terminal|layout:[a-zA-Z0-9][a-zA-Z0-9_-]*|mod:[a-zA-Z0-9][a-zA-Z0-9_-]*)$/;

function validateKeyAction(action, location) {
  if (typeof action === "string") {
    if (action.length === 0) throw new Error(`Invalid key action for ${location}: expected a non-empty string or binding object.`);
    return;
  }
  if (!isPlainObject(action)) {
    throw new Error(`Invalid key action for ${location}: expected a non-empty string or binding object.`);
  }
  if (typeof action.command !== "string" || action.command.length === 0) {
    throw new Error(`Invalid key binding for ${location}: command must be a non-empty string.`);
  }
  if (action.args !== undefined && !isPlainObject(action.args)) {
    throw new Error(`Invalid key binding for ${location}: args must be an object.`);
  }
}

async function collectSuggestedKeys(sourceRoot) {
  const file = path.join(sourceRoot, "keys.json");
  const stat = await lstatOrNull(file);
  if (!stat) return null;
  if (stat.isSymbolicLink()) throw new Error(`Refusing a symbolic-link keys file: ${file}`);
  if (!stat.isFile()) throw new Error(`Suggested keys path is not a regular file: ${file}`);
  let parsed;
  try {
    parsed = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`Suggested keys.json is not valid JSON: ${file}: ${error.message}`, { cause: error });
  }
  if (!isPlainObject(parsed)) throw new Error(`Suggested keys.json must contain a JSON object: ${file}`);
  const sections = Object.create(null);
  for (const [section, entries] of Object.entries(parsed)) {
    if (!KEY_SECTION_RE.test(section)) {
      throw new Error(`Suggested keys.json has an unsupported section: ${JSON.stringify(section)}`);
    }
    if (!isPlainObject(entries)) {
      throw new Error(`Suggested keys.json section ${JSON.stringify(section)} must be an object.`);
    }
    const bindings = Object.create(null);
    for (const [key, action] of Object.entries(entries)) {
      if (key.length === 0) throw new Error(`Suggested keys.json has an empty key in ${JSON.stringify(section)}.`);
      validateKeyAction(action, `${section}.${key}`);
      bindings[key] = structuredClone(action);
    }
    sections[section] = bindings;
  }
  return sections;
}

async function readTargetKeys(appHome) {
  const file = path.join(appHome, "keys.json");
  await assertNoSymlinkComponents(appHome, file);
  const stat = await lstatOrNull(file);
  if (!stat) return { file, exists: false, text: null, data: {}, hash: null };
  if (stat.isSymbolicLink()) throw new Error(`Refusing to edit a symbolic-link keys file: ${file}`);
  if (!stat.isFile()) throw new Error(`Refusing to edit a non-regular keys file: ${file}`);
  const text = await fs.readFile(file, "utf8");
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`Herdr keys.json is not valid JSON: ${file}: ${error.message}\nNo target files were changed.`, { cause: error });
  }
  if (!isPlainObject(data)) {
    throw new Error(`Herdr keys.json must contain a JSON object: ${file}\nNo target files were changed.`);
  }
  for (const [section, entries] of Object.entries(data)) {
    if (!isPlainObject(entries)) {
      throw new Error(`Herdr keys.json section ${JSON.stringify(section)} must be an object: ${file}\nNo target files were changed.`);
    }
  }
  return { file, exists: true, text, data, hash: sha256(text) };
}

async function prepareKeys(appHome, suggestedKeys) {
  if (!suggestedKeys) return null;
  const existingRecord = await readKeysRecord(appHome);
  const target = await readTargetKeys(appHome);
  const originalSections = new Set(Object.keys(target.data));
  const usedKeys = new Set();
  for (const entries of Object.values(target.data)) {
    for (const key of Object.keys(entries)) usedKeys.add(key);
  }
  const next = structuredClone(target.data);
  const added = [];
  const skipped = [];
  for (const [section, entries] of Object.entries(suggestedKeys)) {
    for (const [key, action] of Object.entries(entries)) {
      if (usedKeys.has(key)) {
        skipped.push(`${section}:${key}`);
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(next, section)) next[section] = {};
      Object.defineProperty(next[section], key, {
        value: structuredClone(action),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      usedKeys.add(key);
      added.push({
        section,
        key,
        action: structuredClone(action),
        sectionExisted: originalSections.has(section),
      });
    }
  }
  const owned = existingRecord
    ? existingRecord.bindings
        .filter((binding) => {
          const entries = Object.prototype.hasOwnProperty.call(target.data, binding.section)
            ? target.data[binding.section]
            : null;
          return Boolean(entries && Object.prototype.hasOwnProperty.call(entries, binding.key));
        })
        .map((binding) => structuredClone(binding))
    : [];
  for (const binding of added) {
    const index = owned.findIndex((item) => item.section === binding.section && item.key === binding.key);
    if (index >= 0) owned[index] = structuredClone(binding);
    else owned.push(structuredClone(binding));
  }
  const write = added.length > 0;
  const removeRecord = !write && Boolean(existingRecord) && owned.length === 0;
  const writeRecord = write ||
    (!removeRecord && Boolean(existingRecord) && owned.length !== existingRecord.bindings.length);
  const text = write ? `${JSON.stringify(next, null, 2)}\n` : null;
  return {
    appHome,
    file: target.file,
    write,
    text,
    hash: target.hash,
    existed: target.exists,
    added,
    skipped,
    recordBindings: owned,
    writeRecord,
    removeRecord,
  };
}

async function assertKeysSnapshotUnchanged(plan, reason) {
  await assertNoSymlinkComponents(plan.appHome, plan.file);
  const current = await lstatOrNull(plan.file);
  if (plan.existed) {
    if (!current) {
      throw new Error(`keys.json changed during install: ${plan.file}; ${reason}`);
    }
    if (current.isSymbolicLink() || !current.isFile()) {
      throw new Error(`Refusing to edit a non-regular keys file: ${plan.file}`);
    }
    if (sha256(await fs.readFile(plan.file)) !== plan.hash) {
      throw new Error(`keys.json changed during install: ${plan.file}; ${reason}`);
    }
  } else if (current) {
    throw new Error(`keys.json appeared during install: ${plan.file}; ${reason}`);
  }
}

async function applyKeys(plan) {
  if (!plan) return;
  const mutatesRecord = plan.writeRecord || plan.removeRecord;
  if (plan.write || mutatesRecord) {
    await assertKeysSnapshotUnchanged(plan, "no keys were replaced.");
  }
  if (plan.writeRecord) await writeKeysRecord(plan.appHome, plan.recordBindings);
  else if (plan.removeRecord) await removeKeysRecord(plan.appHome);
  if (!plan.write) {
    if (plan.skipped.length > 0) {
      console.log(`Kept existing key binding(s) in ${plan.file}: ${plan.skipped.join(", ")}.`);
    }
    return;
  }
  await assertKeysSnapshotUnchanged(
    plan,
    "the pending ownership record was left for the next install/uninstall.",
  );
  await writeFileAtomic(plan.file, plan.text, 0o644);
  const names = plan.added.map((binding) => `${binding.section}:${binding.key}`);
  console.log(`Added suggested key binding(s) to ${plan.file}: ${names.join(", ")}.`);
  if (plan.skipped.length > 0) {
    console.log(`Kept existing key binding(s): ${plan.skipped.join(", ")}.`);
  }
}

async function prepareInstall(appHome, source, force) {
  const targetDirectory = modDir(appHome);
  const targetDataDirectory = dataDir(appHome);
  const targetManifest = manifestPath(appHome);

  if (path.resolve(source.modDir) === path.resolve(targetDirectory)) {
    throw new Error("Source and target are the same mod folder; refusing to install over itself.");
  }

  const targetStat = await lstatOrNull(targetDirectory);
  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      throw new Error(`Refusing a symbolic-link target: ${targetDirectory}`);
    }
    if (!targetStat.isDirectory()) {
      throw new Error(`Target mod path is not a directory: ${targetDirectory}`);
    }
  }

  const manifest = await readManifest(appHome);
  if (targetStat && !manifest) {
    throw new Error(
      `Refusing an unowned collision at ${targetDirectory}.\nNo ${targetManifest} proves this installer owns it. Move the folder aside or install with Herdr's own mod tools.`,
    );
  }

  const issues = [];
  const sourcePaths = new Set(source.files.map((file) => file.relative));

  for (const file of source.files) {
    const target = localPath(targetDirectory, file.relative);
    await addParentIssues(targetDirectory, target, issues);
    const stat = await lstatOrNull(target);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      issues.push(`Refusing to replace a symbolic link: ${target}`);
      continue;
    }
    if (!stat.isFile()) {
      issues.push(`Refusing to replace a non-regular file: ${target}`);
      continue;
    }

    const oldHash = manifest?.files[file.relative];
    if (!oldHash) {
      issues.push(`Unowned target file would be replaced: ${target}`);
      continue;
    }

    const currentHash = sha256(await fs.readFile(target));
    if (currentHash !== oldHash && currentHash !== file.hash && !force) {
      issues.push(
        `Owned file was edited locally: ${target} (use --force to replace it with reviewed source)`,
      );
    }
  }

  if (issues.length > 0) {
    throw new Error(
      `Refusing to install; no target files were changed:\n${issues
        .map((issue) => `  - ${issue}`)
        .join("\n")}`,
    );
  }

  return { appHome, source, targetDirectory, targetDataDirectory, manifest, sourcePaths };
}

// Validate the exact buffered source (including runtime.json) before replacing
// the live mod.
async function checkInstallSource(source) {
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), "insights-install-check-"));
  try {
    for (const file of source.files) {
      const target = localPath(modDir(staging), file.relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.data, { mode: file.mode });
    }
    const check = await runHerdr(["check", modDir(staging)], {
      env: { HERDR_APP_HOME: staging, HOME: staging },
    });
    relayHerdrOutput(check);
    if (check.error || check.code !== 0 || check.signal) {
      throw new Error(`${herdrFailure(check, "herdr-app check")}\nNo installed mod files were changed.`);
    }
    console.log("herdr-app check passed (insights, staged source).");
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function applyInstall(plan) {
  const { appHome, source, targetDirectory, targetDataDirectory, manifest, sourcePaths } = plan;
  await ensureDirectory(appHome, path.join(appHome, "mods"), "Herdr mods directory");
  await ensureDirectory(appHome, targetDirectory, "Insights mod directory");
  await ensureDirectory(appHome, targetDataDirectory, "Insights data directory", 0o700);

  const written = [];
  const unchanged = [];
  for (const file of source.files) {
    const target = localPath(targetDirectory, file.relative);
    await ensureDirectory(
      appHome,
      path.dirname(target),
      `Target directory for ${file.relative}`,
    );

    const existing = await lstatOrNull(target);
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`Refusing to replace a non-regular file: ${target}`);
      }
      if (sha256(await fs.readFile(target)) === file.hash) {
        unchanged.push(file.relative);
        continue;
      }
    }

    await writeFileAtomic(target, file.data, file.mode);
    written.push(file.relative);
  }

  const removed = [];
  const keptStale = [];
  const retainedHashes = Object.create(null);
  if (manifest) {
    for (const [relative, oldHash] of Object.entries(manifest.files)) {
      if (sourcePaths.has(relative)) continue;
      const target = localPath(targetDirectory, relative);
      try {
        await assertNoSymlinkComponents(appHome, target);
      } catch (error) {
        keptStale.push(`${target} (${error.message})`);
        retainedHashes[relative] = oldHash;
        continue;
      }
      const stat = await lstatOrNull(target);
      if (!stat) continue;
      if (stat.isSymbolicLink() || !stat.isFile()) {
        keptStale.push(`${target} (not a regular file)`);
        retainedHashes[relative] = oldHash;
        continue;
      }
      if (sha256(await fs.readFile(target)) !== oldHash) {
        keptStale.push(`${target} (edited locally)`);
        retainedHashes[relative] = oldHash;
        continue;
      }
      await fs.unlink(target);
      removed.push(relative);
    }
  }

  // Keep ownership proof for stale files we deliberately left in place.
  const installedHashes = {
    ...retainedHashes,
    ...Object.fromEntries(source.files.map((file) => [file.relative, file.hash])),
  };
  await writeManifest(appHome, installedHashes);

  console.log(
    `Installed ${source.files.length} owned file(s) to ${targetDirectory} ` +
      `(${written.length} written, ${unchanged.length} unchanged${
        removed.length ? `, ${removed.length} stale removed` : ""
      }).`,
  );
  console.log(`Generated ${RUNTIME_NAME} for Node ${process.execPath}.`);
  console.log(`Insights data stays at ${targetDataDirectory}; insights.json is untouched.`);
  for (const kept of keptStale) {
    console.warn(`Kept an owned file no longer in the source: ${kept}`);
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    console.error(usage());
    return 2;
  }

  if (options.help) {
    console.log(usage());
    return 0;
  }

  try {
    assertSupportedNodeVersion();
    const sourceRoot = options.source ? path.resolve(expandHome(options.source)) : PACKAGE_ROOT;
    // Validate the source before creating the app home. A bad --source must
    // not leave a new target directory behind.
    const source = await collectInstallSource(sourceRoot);
    const suggestedKeys = await collectSuggestedKeys(sourceRoot);
    const appHome = await resolveAppHome(options.appHome);
    await withInstallerLock(appHome, async () => {
      // Preflight every target before changing the live mod.
      let plan = await prepareInstall(appHome, source, options.force);
      let keys = await prepareKeys(appHome, suggestedKeys);
      const toolbar = options.toolbar
        ? await prepareToolbar(appHome)
        : await prepareStaleToolbarCleanup(appHome);
      await checkInstallSource(source);
      // Native checks yield to the running app. Refuse edits/collisions made
      // during validation before replacing any live files.
      plan = await prepareInstall(appHome, plan.source, options.force);
      keys = await prepareKeys(appHome, suggestedKeys);
      await applyInstall(plan);
      await applyKeys(keys);
      if (options.toolbar) await applyToolbar(toolbar);
      else await clearStaleToolbarRecord(toolbar);
      // Default installation never opens a tab.
      if (options.open) {
        const opened = await runHerdr(["do", "tab.new", '{"name":"Insights","mod":"insights"}'], {
          env: { HERDR_APP_HOME: appHome },
        });
        relayHerdrOutput(opened);
        if (opened.error || opened.code !== 0 || opened.signal) {
          throw new Error(`${herdrFailure(opened, "Opening Insights")}\nFiles are installed; open the tab from the command palette.`);
        }
        console.log("Opened the Insights tab.");
      }
    });
    return 0;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return 1;
  }
}

process.exitCode = await main();
