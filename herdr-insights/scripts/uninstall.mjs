import { promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  assertNoSymlinkComponents,
  isInside,
  lstatOrNull,
  localPath,
  manifestPath,
  modDir,
  readKeysRecord,
  readManifest,
  removeKeysRecord,
  resolveAppHome,
  sha256,
  writeFileAtomic,
  writeManifest,
  withInstallerLock,
} from "./lib.mjs";

import { prepareToolbarRemoval, removeToolbar } from "./toolbar.mjs";

function usage() {
  return `Insights safe uninstaller

Usage:
  npm run uninstall:local -- [options]
  node scripts/uninstall.mjs [options]

Options:
  --app-home <folder>   Herdr app home (default: $HERDR_APP_HOME or ~/.config/herdr-app)
  -h, --help            Show this help

Only files recorded in data/insights/install-manifest.json are removed, and only
when their content still matches. The owned personal toolbar layout is removed
only if unchanged; Herdr returns to the original layout first. Edited/unowned
files, shipped layouts, keys and data/insights/insights.json are left alone.
`;
}

function parseArgs(argv) {
  const options = { appHome: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--help" || argument === "-h") {
      options.help = true;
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

function ownedParentDirectories(targetDirectory, target) {
  const parents = [];
  let current = path.dirname(target);
  while (isInside(targetDirectory, current)) {
    parents.push(current);
    if (path.resolve(current) === path.resolve(targetDirectory)) break;
    current = path.dirname(current);
  }
  return parents;
}

async function pruneOwnedDirectories(directories) {
  const ordered = [...new Set(directories)].sort(
    (left, right) => right.split(path.sep).length - left.split(path.sep).length,
  );
  for (const directory of ordered) {
    try {
      await fs.rmdir(directory);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTEMPTY" || error.code === "EEXIST") {
        continue;
      }
      throw error;
    }
  }
}

async function prepareUninstall(appHome) {
  const targetDirectory = modDir(appHome);
  const targetManifest = manifestPath(appHome);
  const manifest = await readManifest(appHome);

  if (!manifest) {
    const target = await lstatOrNull(targetDirectory);
    if (target) {
      throw new Error(
        `No install manifest at ${targetManifest}; refusing to remove unowned files in ${targetDirectory}.`,
      );
    }
    return null;
  }

  const targetStat = await lstatOrNull(targetDirectory);
  if (targetStat?.isSymbolicLink()) {
    throw new Error(`Refusing a symbolic-link target: ${targetDirectory}`);
  }
  if (targetStat && !targetStat.isDirectory()) {
    throw new Error(`Target mod path is not a directory: ${targetDirectory}`);
  }

  return { appHome, targetDirectory, targetManifest, manifest, targetStat };
}

async function applyUninstall(plan) {
  const { appHome, targetDirectory, targetManifest, manifest, targetStat } = plan;
  const removed = [];
  const kept = [];
  const ownedParents = [];
  const remaining = Object.create(null);

  const entries = targetStat ? Object.entries(manifest.files) : [];
  for (const [relative, oldHash] of entries) {
    const target = localPath(targetDirectory, relative);

    try {
      await assertNoSymlinkComponents(appHome, target);
    } catch (error) {
      kept.push(`${target} (${error.message})`);
      remaining[relative] = oldHash;
      continue;
    }

    const stat = await lstatOrNull(target);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      kept.push(`${target} (not a regular file)`);
      remaining[relative] = oldHash;
      continue;
    }

    const currentHash = sha256(await fs.readFile(target));
    if (currentHash !== oldHash) {
      kept.push(`${target} (edited locally)`);
      remaining[relative] = oldHash;
      continue;
    }

    await fs.unlink(target);
    removed.push(relative);
    ownedParents.push(...ownedParentDirectories(targetDirectory, target));
  }

  if (targetStat && removed.length > 0) {
    await pruneOwnedDirectories(ownedParents);
  }

  const remainingEntries = Object.entries(remaining);
  if (remainingEntries.length > 0) {
    await writeManifest(appHome, Object.fromEntries(remainingEntries));
  } else {
    const currentManifest = await lstatOrNull(targetManifest);
    if (currentManifest) {
      if (currentManifest.isSymbolicLink() || !currentManifest.isFile()) {
        throw new Error(`Refusing to remove a non-regular manifest: ${targetManifest}`);
      }
      await fs.unlink(targetManifest);
    }
  }

  console.log(`Removed ${removed.length} unchanged owned file(s).`);
  for (const entry of kept) {
    console.warn(`Kept ${entry}.`);
  }
  console.log("Left data/insights, insights.json and unowned files in place.");
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function prepareKeyRemoval(appHome) {
  if (!appHome) return null;
  const record = await readKeysRecord(appHome);
  if (!record) return null;
  const file = path.join(appHome, "keys.json");
  await assertNoSymlinkComponents(appHome, file);
  const stat = await lstatOrNull(file);
  let keys = null;
  if (stat) {
    if (stat.isSymbolicLink()) throw new Error(`Refusing to edit a symbolic-link keys file: ${file}`);
    if (!stat.isFile()) throw new Error(`Refusing to edit a non-regular keys file: ${file}`);
    const text = await fs.readFile(file, "utf8");
    let data;
    try {
      data = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new Error(`Herdr keys.json is not valid JSON: ${file}: ${error.message}\nNo files were removed.`, { cause: error });
    }
    if (!isPlainObject(data)) {
      throw new Error(`Herdr keys.json must contain a JSON object: ${file}\nNo files were removed.`);
    }
    for (const [section, entries] of Object.entries(data)) {
      if (!isPlainObject(entries)) {
        throw new Error(`Herdr keys.json section ${JSON.stringify(section)} must be an object: ${file}\nNo files were removed.`);
      }
    }
    keys = { file, data, hash: sha256(text) };
  }
  const next = keys ? structuredClone(keys.data) : null;
  const removed = [];
  const kept = [];
  if (next) {
    for (const binding of record.bindings) {
      const entries = Object.prototype.hasOwnProperty.call(next, binding.section) ? next[binding.section] : null;
      if (!entries || !Object.prototype.hasOwnProperty.call(entries, binding.key)) continue;
      if (isDeepStrictEqual(entries[binding.key], binding.action)) {
        delete entries[binding.key];
        removed.push(binding);
      } else {
        kept.push(binding);
      }
    }
    const touchedSections = new Set(removed.map((binding) => binding.section));
    for (const section of touchedSections) {
      if (!next[section] || Object.keys(next[section]).length > 0) continue;
      const ownedInSection = record.bindings.filter((binding) => binding.section === section);
      if (ownedInSection.every((binding) => binding.sectionExisted === false)) {
        delete next[section];
      }
    }
  }
  const writeKeys = Boolean(keys && removed.length > 0);
  return {
    appHome,
    record,
    keys,
    writeKeys,
    text: writeKeys ? `${JSON.stringify(next, null, 2)}\n` : null,
    removed,
    kept,
  };
}

async function removeKeys(plan) {
  if (!plan) return;
  if (plan.writeKeys) {
    await assertNoSymlinkComponents(plan.appHome, plan.keys.file);
    const current = await lstatOrNull(plan.keys.file);
    if (!current || current.isSymbolicLink() || !current.isFile()) {
      throw new Error(`keys.json changed during uninstall: ${plan.keys.file}; no keys removed.`);
    }
    if (sha256(await fs.readFile(plan.keys.file)) !== plan.keys.hash) {
      throw new Error(`keys.json changed during uninstall: ${plan.keys.file}; no keys removed.`);
    }
    await writeFileAtomic(plan.keys.file, plan.text, 0o644);
  }
  await removeKeysRecord(plan.appHome);
  if (plan.removed.length > 0) {
    console.log(`Removed ${plan.removed.length} unchanged installer-added key binding(s).`);
  }
  if (plan.kept.length > 0) {
    console.warn(`Kept ${plan.kept.length} modified installer-added key binding(s).`);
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
    const appHome = await resolveAppHome(options.appHome, { create: false });
    await withInstallerLock(appHome, async () => {
      // Validate ownership, manifests and target types before deleting anything.
      const plan = appHome ? await prepareUninstall(appHome) : null;
      const toolbar = await prepareToolbarRemoval(appHome);
      const keys = await prepareKeyRemoval(appHome);
      await removeToolbar(toolbar);
      await removeKeys(keys);
      if (plan) await applyUninstall(plan);
      if (!plan && !toolbar && !keys) {
        console.log("Insights is not installed by this package; nothing to remove.");
      }
    });
    return 0;
  } catch (error) {
    console.error(`Error: ${error.message}`);
    return 1;
  }
}

process.exitCode = await main();
