import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  APP_FILES,
  DEFAULT_MOD_FILES,
  INSTALL_SCRIPT,
  PACKAGE_ROOT,
  RUNTIME_REL,
  TOOLBAR_LAYOUT,
  UNINSTALL_SCRIPT,
  assertFailure,
  assertStagedChecks,
  assertSuccess,
  createFakeRunner,
  createSource,
  exists,
  hash,
  listFiles,
  makeEnvironment,
  readJson,
  readLog,
  runInstall,
  runUninstall,
  snapshotTree,
  temporaryRoot,
  writeTree,
} from "./install-fixtures.mjs";


function runtimeContent(nodePath = process.execPath) {
  return `${JSON.stringify({ node: nodePath })}\n`;
}

function ownedFiles() {
  return [...Object.keys(DEFAULT_MOD_FILES), RUNTIME_REL].sort();
}

test("manifest keys round-trip safely, including __proto__", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root, { ...DEFAULT_MOD_FILES, ["__proto__"]: "owned\n" });
  const appHome = path.join(root, "app");
  await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const manifest = await readJson(path.join(appHome, "data/insights/install-manifest.json"));
  assert.equal(manifest.files.__proto__, hash("owned\n"));
  assertSuccess(runUninstall({ appHome, fake }));
  assert.equal(await exists(path.join(appHome, "mods/insights/__proto__")), false);
});

test("corrupt manifests fail closed with recovery guidance and preserve data", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app");
  await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const manifest = path.join(appHome, "data/insights/install-manifest.json");
  await fs.writeFile(manifest, "{broken");
  const before = await snapshotTree(appHome);
  for (const result of [runInstall({ appHome, fake, sourceRoot }), runUninstall({ appHome, fake })]) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /preserve or move aside both/);
    assert.match(result.stderr, /insights.json.*in place/);
  }
  assert.deepEqual(await snapshotTree(appHome), before);
});

test("reinstall retains ownership proof for edited stale files", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root, { ...DEFAULT_MOD_FILES, "stale.js": "original\n" });
  const appHome = path.join(root, "app");
  await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const target = path.join(appHome, "mods/insights/stale.js");
  await fs.writeFile(target, "local edit\n");
  await fs.unlink(path.join(sourceRoot, "mods/insights/stale.js"));
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const manifest = await readJson(path.join(appHome, "data/insights/install-manifest.json"));
  assert.equal(manifest.files["stale.js"], hash("original\n"));
  assert.equal(await fs.readFile(target, "utf8"), "local edit\n");
  await fs.writeFile(target, "original\n");
  assertSuccess(runUninstall({ appHome, fake }));
  assert.equal(await exists(target), false);
});

test("fresh install copies only owned mod files and preserves local app state", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root, DEFAULT_MOD_FILES, "reviewed source's tree");
  const appHome = path.join(root, "herdr app's home (dev)");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  const result = runInstall({ appHome, fake, pathLookup: true, sourceRoot });
  assertSuccess(result);
  assert.equal((await fs.stat(path.join(appHome, "data/insights"))).mode & 0o777, 0o700);

  assert.deepEqual(
    await listFiles(path.join(appHome, "mods", "insights")),
    ownedFiles(),
  );
  for (const [relative, content] of Object.entries(DEFAULT_MOD_FILES)) {
    assert.equal(
      await fs.readFile(path.join(appHome, "mods", "insights", relative), "utf8"),
      content,
      relative,
    );
  }
  assert.equal(
    await fs.readFile(path.join(appHome, "mods", "insights", RUNTIME_REL), "utf8"),
    runtimeContent(),
  );

  for (const [relative, content] of Object.entries(APP_FILES)) {
    assert.equal(
      await fs.readFile(path.join(appHome, relative), "utf8"),
      content,
      `preserved ${relative}`,
    );
  }

  assert.equal(await exists(path.join(appHome, "README.md")), false);
  assert.equal(await exists(path.join(appHome, "tests", "source-only.txt")), false);
  assert.equal(await exists(path.join(appHome, "layouts", "other.json")), false);

  const manifest = await readJson(path.join(appHome, "data", "insights", "install-manifest.json"));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.owner, "herdr-insights");
  assert.equal(manifest.target, "mods/insights");
  assert.deepEqual(Object.keys(manifest.files).sort(), ownedFiles());
  for (const [relative, content] of Object.entries(DEFAULT_MOD_FILES)) {
    assert.equal(manifest.files[relative], hash(content), relative);
  }
  assert.equal(manifest.files[RUNTIME_REL], hash(runtimeContent()));

  await assertStagedChecks(await readLog(fake), ["insights"], appHome);

  const fakeHome = path.join(root, "fake home");
  if (await exists(fakeHome)) {
    assert.deepEqual(await fs.readdir(fakeHome), []);
  }
});

test("Herdr-generated declarations and jsconfig.json are ignored by source installs", async (t) => {
  const root = await temporaryRoot(t);
  const generatedFiles = {
    "insights.d.ts": "declare const generated: true;\n",
    "jsconfig.json": '{"compilerOptions":{"strict":true}}\n',
    "nested/schema.d.ts": "export type Generated = true;\n",
    "nested/jsconfig.json": '{"compilerOptions":{}}\n',
  };
  const sourceRoot = await createSource(root, {
    ...DEFAULT_MOD_FILES,
    ...generatedFiles,
  });
  const appHome = path.join(root, "app home");
  await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
  const fake = await createFakeRunner(root);

  const result = runInstall({ appHome, fake, sourceRoot });
  assertSuccess(result);
  assert.match(result.stdout, /Installed 7 owned file/);

  const installed = await listFiles(path.join(appHome, "mods", "insights"));
  assert.deepEqual(installed, ownedFiles());

  const manifest = await readJson(
    path.join(appHome, "data", "insights", "install-manifest.json"),
  );
  assert.deepEqual(Object.keys(manifest.files).sort(), ownedFiles());
  for (const relative of Object.keys(generatedFiles)) {
    assert.equal(
      await exists(path.join(sourceRoot, "mods", "insights", relative)),
      true,
      `generated source ${relative}`,
    );
    assert.equal(
      await exists(path.join(appHome, "mods", "insights", relative)),
      false,
      `not copied ${relative}`,
    );
    assert.equal(manifest.files[relative], undefined, `not hashed ${relative}`);
  }
});

test("runtime.json is generated from the installer Node, replaces a source copy, and rejects a source symlink", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root, {
    ...DEFAULT_MOD_FILES,
    [RUNTIME_REL]: '{"node":"/definitely/not/the/installer/node"}\n',
  });
  const appHome = path.join(root, "runtime app home");
  await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
  const fake = await createFakeRunner(root);

  const result = runInstall({ appHome, fake, sourceRoot });
  assertSuccess(result);
  assert.match(result.stdout, /Generated runtime\.json for Node /);

  const runtimePath = path.join(appHome, "mods", "insights", RUNTIME_REL);
  assert.equal(await fs.readFile(runtimePath, "utf8"), runtimeContent());
  assert.deepEqual(JSON.parse(await fs.readFile(runtimePath, "utf8")), {
    node: process.execPath,
  });
  const manifest = await readJson(
    path.join(appHome, "data", "insights", "install-manifest.json"),
  );
  assert.equal(manifest.files[RUNTIME_REL], hash(runtimeContent()));

  const symlinkSource = await createSource(
    root,
    DEFAULT_MOD_FILES,
    "runtime symlink source",
  );
  const outside = path.join(root, "outside-runtime.json");
  await fs.writeFile(outside, '{"node":"outside"}\n');
  await fs.symlink(outside, path.join(symlinkSource, "mods", "insights", RUNTIME_REL));
  const symlinkApp = path.join(root, "runtime symlink app");
  const refused = runInstall({ appHome: symlinkApp, fake, sourceRoot: symlinkSource });
  assertFailure(refused);
  assert.match(refused.stderr, /symbolic link/i);
  assert.equal(await fs.readFile(outside, "utf8"), '{"node":"outside"}\n');
  assert.equal(await exists(path.join(symlinkApp, "mods", "insights")), false);
});

test("reinstall is idempotent, updates reviewed files, removes stale ones, and keeps local extras", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const localExtra = path.join(appHome, "mods", "insights", "local-note.txt");
  await fs.writeFile(localExtra, "keep me\n");

  await fs.writeFile(
    path.join(sourceRoot, "mods", "insights", "main.js"),
    "export default class Insights { version = 2; }\n",
  );
  await writeTree(path.join(sourceRoot, "mods", "insights"), {
    "extra/new.mjs": "export const added = true;\n",
  });
  await fs.unlink(path.join(sourceRoot, "mods", "insights", "icons", "insights.svg"));

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.equal(
    await fs.readFile(path.join(appHome, "mods", "insights", "main.js"), "utf8"),
    "export default class Insights { version = 2; }\n",
  );
  assert.equal(await exists(path.join(appHome, "mods", "insights", "extra", "new.mjs")), true);
  assert.equal(await exists(path.join(appHome, "mods", "insights", "icons", "insights.svg")), false);
  assert.equal(await fs.readFile(localExtra, "utf8"), "keep me\n");

  const manifest = await readJson(path.join(appHome, "data", "insights", "install-manifest.json"));
  assert.equal(manifest.files["extra/new.mjs"], hash("export const added = true;\n"));
  assert.equal(manifest.files["icons/insights.svg"], undefined);
  assert.equal(manifest.files["local-note.txt"], undefined);

  const third = runInstall({ appHome, fake, sourceRoot });
  assertSuccess(third);
  assert.match(third.stdout, /0 written/);
  assert.equal(await fs.readFile(localExtra, "utf8"), "keep me\n");

  const log = await readLog(fake);
  assert.equal(log.filter((entry) => entry.args[0] === "check").length, 3);
});

test("locally edited owned files are refused unless --force is explicit", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const targetMain = path.join(appHome, "mods", "insights", "main.js");
  await fs.writeFile(targetMain, "local edit\n");
  await fs.writeFile(
    path.join(sourceRoot, "mods", "insights", "main.js"),
    "reviewed edit\n",
  );
  const logBefore = (await readLog(fake)).length;

  const refused = runInstall({ appHome, fake, sourceRoot });
  assertFailure(refused);
  assert.match(refused.stderr, /edited locally/i);
  assert.equal(await fs.readFile(targetMain, "utf8"), "local edit\n");
  assert.equal((await readLog(fake)).length, logBefore);

  const forced = runInstall({ appHome, fake, sourceRoot, extra: ["--force"] });
  assertSuccess(forced);
  assert.equal(await fs.readFile(targetMain, "utf8"), "reviewed edit\n");
  const manifest = await readJson(path.join(appHome, "data", "insights", "install-manifest.json"));
  assert.equal(manifest.files["main.js"], hash("reviewed edit\n"));
});

test("runtime.json is idempotent, protected from local edits, and never overwrites unowned copies", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "runtime idempotence app");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const runtimePath = path.join(appHome, "mods", "insights", RUNTIME_REL);
  const dataPath = path.join(appHome, "data", "insights", "insights.json");
  assert.equal(await fs.readFile(runtimePath, "utf8"), runtimeContent());
  assert.equal(await fs.readFile(dataPath, "utf8"), APP_FILES["data/insights/insights.json"]);

  const second = runInstall({ appHome, fake, sourceRoot });
  assertSuccess(second);
  assert.match(second.stdout, /0 written/);
  assert.equal(await fs.readFile(runtimePath, "utf8"), runtimeContent());
  assert.equal(await fs.readFile(dataPath, "utf8"), APP_FILES["data/insights/insights.json"]);

  await fs.writeFile(runtimePath, '{"node":"/local/edit"}\n');
  const refused = runInstall({ appHome, fake, sourceRoot });
  assertFailure(refused);
  assert.match(refused.stderr, /edited locally/i);
  assert.equal(await fs.readFile(runtimePath, "utf8"), '{"node":"/local/edit"}\n');
  assert.equal(await fs.readFile(dataPath, "utf8"), APP_FILES["data/insights/insights.json"]);

  const forced = runInstall({ appHome, fake, sourceRoot, extra: ["--force"] });
  assertSuccess(forced);
  assert.equal(await fs.readFile(runtimePath, "utf8"), runtimeContent());
  const manifest = await readJson(
    path.join(appHome, "data", "insights", "install-manifest.json"),
  );
  assert.equal(manifest.files[RUNTIME_REL], hash(runtimeContent()));
  assert.equal(await fs.readFile(dataPath, "utf8"), APP_FILES["data/insights/insights.json"]);

  const collisionApp = path.join(root, "runtime collision app");
  await writeTree(collisionApp, {
    "mods/insights/runtime.json": '{"node":"someone else"}\n',
    "data/insights/install-manifest.json": JSON.stringify({
      version: 1,
      owner: "herdr-insights",
      target: "mods/insights",
      files: {},
    }),
  });
  const collisionFake = await createFakeRunner(path.join(root, "collision runner"));
  const collision = runInstall({
    appHome: collisionApp,
    fake: collisionFake,
    sourceRoot,
    extra: ["--force"],
  });
  assertFailure(collision);
  assert.match(collision.stderr, /Unowned target file would be replaced: .*runtime\.json/);
  assert.equal(
    await fs.readFile(path.join(collisionApp, "mods", "insights", RUNTIME_REL), "utf8"),
    '{"node":"someone else"}\n',
  );
  assert.deepEqual(await readLog(collisionFake), []);
});

test("unowned collisions are refused even with --force and are never overwritten", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, {
    ...APP_FILES,
    "mods/insights/main.js": "someone else's mod\n",
  });
  const fake = await createFakeRunner(root);

  const result = runInstall({ appHome, fake, sourceRoot, extra: ["--force"] });
  assertFailure(result);
  assert.match(result.stderr, /unowned collision/i);
  assert.equal(
    await fs.readFile(path.join(appHome, "mods", "insights", "main.js"), "utf8"),
    "someone else's mod\n",
  );
  assert.equal(await exists(path.join(appHome, "data", "insights", "install-manifest.json")), false);
  assert.deepEqual(await readLog(fake), []);
});

test("source and target symlinks are refused without following or overwriting them", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const outside = path.join(root, "outside.txt");
  await fs.writeFile(outside, "outside stays\n");
  await fs.symlink(outside, path.join(sourceRoot, "mods", "insights", "leak.mjs"));

  const sourceApp = path.join(root, "source app home");
  const fake = await createFakeRunner(root);
  const sourceResult = runInstall({ appHome: sourceApp, fake, sourceRoot });
  assertFailure(sourceResult);
  assert.match(sourceResult.stderr, /symbolic link/i);
  assert.equal(await exists(path.join(sourceApp, "mods", "insights")), false);
  assert.deepEqual(await readLog(fake), []);

  await fs.unlink(path.join(sourceRoot, "mods", "insights", "leak.mjs"));
  const targetApp = path.join(root, "target app home");
  await writeTree(targetApp, { "layouts/main.json": TOOLBAR_LAYOUT });
  assertSuccess(runInstall({ appHome: targetApp, fake, sourceRoot }));
  const targetMain = path.join(targetApp, "mods", "insights", "main.js");
  await fs.unlink(targetMain);
  await fs.symlink(outside, targetMain);

  const targetResult = runInstall({
    appHome: targetApp,
    fake,
    sourceRoot,
    extra: ["--force"],
  });
  assertFailure(targetResult);
  assert.match(targetResult.stderr, /symbolic link/i);
  assert.equal(await fs.readFile(outside, "utf8"), "outside stays\n");
  assert.equal((await fs.lstat(targetMain)).isSymbolicLink(), true);

  const linkedApp = path.join(root, "linked app home");
  const outsideDir = path.join(root, "outside mod");
  await writeTree(outsideDir, { "main.js": "outside mod\n" });
  await fs.mkdir(path.join(linkedApp, "mods"), { recursive: true });
  await fs.symlink(outsideDir, path.join(linkedApp, "mods", "insights"));
  const linkedResult = runInstall({ appHome: linkedApp, fake, sourceRoot });
  assertFailure(linkedResult);
  assert.match(linkedResult.stderr, /symbolic-link target/i);
  assert.equal(await fs.readFile(path.join(outsideDir, "main.js"), "utf8"), "outside mod\n");
});

test("a failed herdr-app check exits nonzero, does not open, and the install can be rerun", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  const failed = runInstall({
    appHome,
    fake,
    sourceRoot,
    fail: "check",
  });
  assertFailure(failed);
  assert.match(failed.stderr, /fake herdr-app: check failed/);
  assert.match(failed.stderr, /herdr-app check failed/);
  assert.deepEqual(await snapshotTree(appHome), Object.entries(APP_FILES).sort(([a], [b]) => a.localeCompare(b)));
  assert.ok(!(await readLog(fake)).some(({ args }) => args[0] === "do"), "no layout or tab changes on failure");

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.equal(await fs.readFile(path.join(appHome, "mods/insights/main.js"), "utf8"), DEFAULT_MOD_FILES["main.js"]);
  assert.equal(
    await fs.readFile(path.join(appHome, "data", "insights", "insights.json"), "utf8"),
    APP_FILES["data/insights/insights.json"],
  );
});

test("uninstall removes only unchanged owned files and preserves data and local edits", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));

  const targetMain = path.join(appHome, "mods", "insights", "main.js");
  await fs.writeFile(targetMain, "local edit\n");
  await fs.writeFile(path.join(appHome, "mods", "insights", "local-note.txt"), "local\n");

  const result = runUninstall({ appHome, fake });
  assertSuccess(result);
  assert.match(result.stdout, /Removed 6 unchanged owned file/);
  assert.match(result.stderr, /Kept .*main\.js.*edited locally/);
  assert.equal(await fs.readFile(targetMain, "utf8"), "local edit\n");
  assert.equal(
    await fs.readFile(path.join(appHome, "mods", "insights", "local-note.txt"), "utf8"),
    "local\n",
  );
  assert.equal(await exists(path.join(appHome, "mods", "insights", "collector.mjs")), false);
  assert.equal(await exists(path.join(appHome, "mods", "insights", "icons", "insights.svg")), false);
  assert.equal(await exists(path.join(appHome, "mods", "insights", RUNTIME_REL)), false);

  for (const [relative, content] of Object.entries(APP_FILES)) {
    assert.equal(await fs.readFile(path.join(appHome, relative), "utf8"), content, relative);
  }

  const manifest = await readJson(path.join(appHome, "data", "insights", "install-manifest.json"));
  assert.deepEqual(Object.keys(manifest.files), ["main.js"]);
  assert.equal(manifest.files["main.js"], hash(DEFAULT_MOD_FILES["main.js"]));
});

test("uninstall removes a clean install, keeps data, and is safe without a manifest", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "clean app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));

  assertSuccess(runUninstall({ appHome, fake }));
  assert.equal(await exists(path.join(appHome, "mods", "insights")), false);
  assert.equal(await exists(path.join(appHome, "data", "insights", "install-manifest.json")), false);
  assert.equal(
    await fs.readFile(path.join(appHome, "data", "insights", "insights.json"), "utf8"),
    APP_FILES["data/insights/insights.json"],
  );
  assert.equal(
    await fs.readFile(path.join(appHome, "data", "insights", "local-note.txt"), "utf8"),
    "local data\n",
  );

  const again = runUninstall({ appHome, fake });
  assertSuccess(again);
  assert.match(again.stdout, /nothing to remove/);

  const unownedHome = path.join(root, "unowned app home");
  await writeTree(unownedHome, { "mods/insights/main.js": "unowned\n" });
  const refused = runUninstall({ appHome: unownedHome });
  assertFailure(refused);
  assert.match(refused.stderr, /No install manifest/);
  assert.equal(
    await fs.readFile(path.join(unownedHome, "mods", "insights", "main.js"), "utf8"),
    "unowned\n",
  );
});

test("uninstall of a missing app home creates nothing", async (t) => {
  const root = await temporaryRoot(t);
  const appHome = path.join(root, "missing app home");
  const result = runUninstall({ appHome });
  assertSuccess(result);
  assert.match(result.stdout, /nothing to remove/);
  assert.equal(await exists(appHome), false);
});

test("uninstall prunes only owned-file parents and preserves nested unowned empty directories", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));

  const unownedNested = path.join(appHome, "mods", "insights", "unowned-empty", "nested");
  const unownedWithinOwnedParent = path.join(appHome, "mods", "insights", "icons", "local-empty", "nested");
  await fs.mkdir(unownedNested, { recursive: true });
  await fs.mkdir(unownedWithinOwnedParent, { recursive: true });

  assertSuccess(runUninstall({ appHome, fake }));
  assert.equal(await exists(unownedNested), true);
  assert.equal(await exists(unownedWithinOwnedParent), true);
  assert.equal(await exists(path.join(appHome, "mods", "insights", "unowned-empty")), true);
  assert.equal(await exists(path.join(appHome, "mods", "insights", "icons")), true);
  assert.equal(await exists(path.join(appHome, "mods", "insights", "core")), false);
  assert.equal(await exists(path.join(appHome, "mods", "insights", "collector.mjs")), false);
});

test("source validation requires main.js and mod.json with place none", async (t) => {
  const root = await temporaryRoot(t);
  const fake = await createFakeRunner(root);

  const wrongPlaceRoot = await createSource(root, {
    ...DEFAULT_MOD_FILES,
    "mod.json": '{"place":"right"}\n',
  });
  const wrongPlaceApp = path.join(root, "wrong place app");
  const wrongPlace = runInstall({ appHome: wrongPlaceApp, fake, sourceRoot: wrongPlaceRoot });
  assertFailure(wrongPlace);
  assert.match(wrongPlace.stderr, /place.*none/i);
  assert.equal(await exists(wrongPlaceApp), false);
  assert.equal(await exists(path.join(wrongPlaceApp, "mods", "insights")), false);

  const noMainRoot = path.join(root, "no main source");
  await writeTree(path.join(noMainRoot, "mods", "insights"), {
    "mod.json": '{"place":"none"}\n',
  });
  const noMainApp = path.join(root, "no main app");
  const noMain = runInstall({ appHome: noMainApp, fake, sourceRoot: noMainRoot });
  assertFailure(noMain);
  assert.match(noMain.stderr, /main\.js/);
  assert.equal(await exists(noMainApp), false);
  assert.equal(await exists(path.join(noMainApp, "mods", "insights")), false);
  assert.deepEqual(await readLog(fake), []);
});

test("stale removal never follows a symlinked target directory", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));

  const outside = path.join(root, "outside core");
  await writeTree(outside, { "usage.mjs": DEFAULT_MOD_FILES["core/usage.mjs"] });
  const targetCore = path.join(appHome, "mods", "insights", "core");
  await fs.rm(targetCore, { recursive: true });
  await fs.symlink(outside, targetCore);
  await fs.unlink(path.join(sourceRoot, "mods", "insights", "core", "usage.mjs"));

  const result = runInstall({ appHome, fake, sourceRoot });
  assertSuccess(result);
  assert.match(result.stderr, /symbolic link/i);
  assert.equal(
    await fs.readFile(path.join(outside, "usage.mjs"), "utf8"),
    DEFAULT_MOD_FILES["core/usage.mjs"],
  );
  assert.equal((await fs.lstat(targetCore)).isSymbolicLink(), true);

  const manifest = await readJson(path.join(appHome, "data", "insights", "install-manifest.json"));
  assert.equal(manifest.files["core/usage.mjs"], hash(DEFAULT_MOD_FILES["core/usage.mjs"]),
    "retain proof without ever following the replacement link");
});

test("manifest path traversal is refused before any target write", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, {
    "data/insights/install-manifest.json": JSON.stringify({
      files: { "../escape.js": hash("escape\n") },
      owner: "herdr-insights",
      target: "mods/insights",
      version: 1,
    }),
  });
  const fake = await createFakeRunner(root);

  const result = runInstall({ appHome, fake, sourceRoot });
  assertFailure(result);
  assert.match(result.stderr, /Path traversal/i);
  assert.equal(await exists(path.join(appHome, "escape.js")), false);
  assert.equal(await exists(path.join(appHome, "mods", "escape.js")), false);
  assert.equal(await exists(path.join(appHome, "mods", "insights")), false);
  assert.deepEqual(await readLog(fake), []);
});

test("installer rejects an older Node before creating mod or data folders", async (t) => {
  const oldNode = findUnsupportedNode();
  if (!oldNode) {
    t.skip("No local Node older than 22.15 is available");
    return;
  }

  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "old node app home");
  const fake = await createFakeRunner(root);
  const environment = makeEnvironment(root, appHome, fake, { pathLookup: true });

  const result = spawnSync(
    oldNode.binary,
    [INSTALL_SCRIPT, "--source", sourceRoot, "--app-home", appHome],
    {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      env: environment,
      maxBuffer: 10 * 1024 * 1024,
      shell: false,
      timeout: 30_000,
    },
  );

  assertFailure(result);
  assert.match(result.stderr, /Node >=22\.15 is required/);
  assert.match(result.stderr, new RegExp(`running ${oldNode.version.replaceAll(".", "\\.")}`));
  assert.equal(await exists(appHome), false);
  assert.deepEqual(await readLog(fake), []);
});

test("uninstaller remains usable on an older Node runtime", async (t) => {
  const oldNode = findUnsupportedNode();
  if (!oldNode) {
    t.skip("No local Node older than 22.15 is available");
    return;
  }

  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "old node uninstall app home");
  await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));

  const result = spawnSync(
    oldNode.binary,
    [UNINSTALL_SCRIPT, "--app-home", appHome],
    {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      env: makeEnvironment(root, appHome, fake),
      maxBuffer: 10 * 1024 * 1024,
      shell: false,
      timeout: 30_000,
    },
  );

  assertSuccess(result);
  assert.equal(await exists(path.join(appHome, "mods", "insights")), false);
  assert.equal(
    await exists(path.join(appHome, "data", "insights", "install-manifest.json")),
    false,
  );
});

test("default install leaves layouts untouched and does not query or clone them", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.deepEqual(await listFiles(path.join(appHome, "layouts")), ["main.json"]);
  assert.equal(await fs.readFile(path.join(appHome, "layouts/main.json"), "utf8"), TOOLBAR_LAYOUT);
  assert.equal(await exists(path.join(appHome, "data/insights/toolbar-install.json")), false);
  const log = await readLog(fake);
  assert.ok(!log.some((entry) => entry.args[0] === "do" || entry.args[0] === "status"),
    "default installation must not touch layouts or open tabs");
});

test("installer adds missing suggested keys and never replaces a key the user has", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const suggested = {
    global: {
      "ctrl-shift-i": { command: "tab.new", args: { name: "Insights", mod: "insights" } },
      "ctrl-shift-t": "should.not.replace",
    },
    "mod:insights": {
      "ctrl-shift-r": "insights.refresh",
      "ctrl-shift-t": "also.not.replace",
    },
  };
  await fs.writeFile(path.join(sourceRoot, "keys.json"), `${JSON.stringify(suggested, null, 2)}\n`);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  const first = runInstall({ appHome, fake, sourceRoot });
  assertSuccess(first);
  assert.match(first.stdout, /Added suggested key binding/);
  const keysFile = path.join(appHome, "keys.json");
  const keys = await readJson(keysFile);
  assert.equal(keys.global["ctrl-shift-t"], "tab.new", "existing binding is preserved");
  assert.deepEqual(keys.global["ctrl-shift-i"], suggested.global["ctrl-shift-i"]);
  assert.equal(keys["mod:insights"]["ctrl-shift-r"], "insights.refresh");
  assert.equal(keys["mod:insights"]["ctrl-shift-t"], undefined,
    "a key already used in another section is not bound again");

  const before = await fs.readFile(keysFile, "utf8");
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.equal(await fs.readFile(keysFile, "utf8"), before, "reinstall keeps keys byte-for-byte");

  const customized = JSON.parse(before);
  customized.global["ctrl-shift-i"] = "other.command";
  const customText = `${JSON.stringify(customized, null, 2)}\n`;
  await fs.writeFile(keysFile, customText);
  assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--force"] }));
  assert.equal(await fs.readFile(keysFile, "utf8"), customText, "an existing key is never replaced");
});

test("invalid or symlinked keys files fail closed before changing the mod", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const fake = await createFakeRunner(root);

  const badTarget = path.join(root, "bad target");
  await writeTree(badTarget, { ...APP_FILES, "keys.json": "{broken" });
  const beforeTarget = await snapshotTree(badTarget);
  const badTargetResult = runInstall({ appHome: badTarget, fake, sourceRoot });
  assertFailure(badTargetResult);
  assert.match(badTargetResult.stderr, /keys\.json is not valid JSON/);
  assert.deepEqual(await snapshotTree(badTarget), beforeTarget);
  assert.equal(await exists(path.join(badTarget, "mods/insights")), false);

  const linkedTarget = path.join(root, "linked target");
  const outside = path.join(root, "outside keys.json");
  await writeTree(linkedTarget, { "layouts/main.json": TOOLBAR_LAYOUT });
  await fs.writeFile(outside, '{"global":{"ctrl-shift-x":"other"}}\n');
  await fs.symlink(outside, path.join(linkedTarget, "keys.json"));
  const linkedResult = runInstall({ appHome: linkedTarget, fake, sourceRoot });
  assertFailure(linkedResult);
  assert.match(linkedResult.stderr, /symbolic link/i);
  assert.equal(await fs.readFile(outside, "utf8"), '{"global":{"ctrl-shift-x":"other"}}\n');
  assert.equal(await exists(path.join(linkedTarget, "mods/insights")), false);

  const badSource = await createSource(root, DEFAULT_MOD_FILES, "bad keys source");
  await fs.writeFile(path.join(badSource, "keys.json"), "{broken");
  const badSourceApp = path.join(root, "bad source app");
  const badSourceResult = runInstall({ appHome: badSourceApp, fake, sourceRoot: badSource });
  assertFailure(badSourceResult);
  assert.match(badSourceResult.stderr, /Suggested keys\.json is not valid JSON/);
  assert.equal(await exists(badSourceApp), false);
});

test("uninstall removes installer-added key bindings after reinstall", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const action = { command: "tab.new", args: { name: "Insights", mod: "insights" } };
  await fs.writeFile(path.join(sourceRoot, "keys.json"), `${JSON.stringify({
    global: { "ctrl-shift-i": action, "ctrl-shift-t": "should.not.replace" },
    "mod:insights": { "ctrl-shift-r": "insights.refresh" },
  }, null, 2)}\n`);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const keysFile = path.join(appHome, "keys.json");
  const recordFile = path.join(appHome, "data/insights/keys-install.json");
  const record = await readJson(recordFile);
  assert.equal(record.owner, "herdr-insights-keys");
  assert.deepEqual(record.bindings.map(({ section, key }) => `${section}:${key}`).sort(), [
    "global:ctrl-shift-i",
    "mod:insights:ctrl-shift-r",
  ]);
  assert.deepEqual(record.bindings.find((binding) => binding.key === "ctrl-shift-i").action, action);

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.deepEqual(await readJson(recordFile), record, "reinstall keeps ownership of added bindings");

  assertSuccess(runUninstall({ appHome, fake }));
  const keys = await readJson(keysFile);
  assert.equal(keys.global["ctrl-shift-i"], undefined);
  assert.equal(keys["mod:insights"], undefined, "an installer-created section is removed when empty");
  assert.equal(keys.global["ctrl-shift-t"], "tab.new", "pre-existing bindings are preserved");
  assert.equal(await exists(recordFile), false);
});

test("uninstall preserves a pre-existing identical key binding", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const action = { command: "tab.new", args: { name: "Insights", mod: "insights" } };
  await fs.writeFile(path.join(sourceRoot, "keys.json"), `${JSON.stringify({
    global: { "ctrl-shift-i": action },
  }, null, 2)}\n`);
  const appHome = path.join(root, "app home");
  const existing = {
    global: { "ctrl-shift-i": action },
    terminal: { "ctrl-shift-c": "terminal.copy" },
  };
  const existingText = `${JSON.stringify(existing, null, 2)}\n`;
  await writeTree(appHome, { ...APP_FILES, "keys.json": existingText });
  const fake = await createFakeRunner(root);

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.equal(await fs.readFile(path.join(appHome, "keys.json"), "utf8"), existingText);
  const recordFile = path.join(appHome, "data/insights/keys-install.json");
  assert.equal(await exists(recordFile), false, "pre-existing bindings are not claimed by the installer");

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.equal(await exists(recordFile), false);
  assertSuccess(runUninstall({ appHome, fake }));
  assert.equal(await fs.readFile(path.join(appHome, "keys.json"), "utf8"), existingText);
});

test("uninstall preserves a key binding edited after install", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const action = { command: "tab.new", args: { name: "Insights", mod: "insights" } };
  await fs.writeFile(path.join(sourceRoot, "keys.json"), `${JSON.stringify({
    global: {
      "ctrl-shift-i": action,
      "ctrl-shift-k": { command: "tab.new", args: { name: "Other", mod: "insights" } },
    },
    "layout:main": { "ctrl-shift-l": "layout.switch" },
  }, null, 2)}\n`);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const keysFile = path.join(appHome, "keys.json");
  const custom = await readJson(keysFile);
  custom.global["ctrl-shift-i"] = "other.command";
  const customText = `${JSON.stringify(custom, null, 2)}\n`;
  await fs.writeFile(keysFile, customText);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.equal(await fs.readFile(keysFile, "utf8"), customText, "reinstall does not overwrite user edits");

  assertSuccess(runUninstall({ appHome, fake }));
  const keys = await readJson(keysFile);
  assert.equal(keys.global["ctrl-shift-i"], "other.command", "user edits are preserved");
  assert.equal(keys.global["ctrl-shift-k"], undefined, "unchanged installer-added bindings are removed");
  assert.equal(keys["layout:main"], undefined);
  assert.equal(keys.global["ctrl-shift-t"], "tab.new");
  assert.equal(await exists(path.join(appHome, "data/insights/keys-install.json")), false);
});

test("installer accepts a suggested key in only its first section", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const first = { command: "tab.new", args: { name: "Insights", mod: "insights" } };
  await fs.writeFile(path.join(sourceRoot, "keys.json"), `${JSON.stringify({
    global: { "ctrl-shift-i": first },
    "mod:insights": { "ctrl-shift-i": "insights.show" },
  }, null, 2)}\n`);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  const keys = await readJson(path.join(appHome, "keys.json"));
  assert.deepEqual(keys.global["ctrl-shift-i"], first);
  assert.equal(keys["mod:insights"], undefined, "the same key is not added to a second section");
  const record = await readJson(path.join(appHome, "data/insights/keys-install.json"));
  assert.deepEqual(record.bindings.map(({ section, key, action }) => ({ section, key, action })), [
    { section: "global", key: "ctrl-shift-i", action: first },
  ]);
});

test("interrupted key install reconciles pending ownership on reinstall and uninstall", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const action = { command: "tab.new", args: { name: "Insights", mod: "insights" } };
  await fs.writeFile(path.join(sourceRoot, "keys.json"), `${JSON.stringify({
    global: { "ctrl-shift-i": action },
  }, null, 2)}\n`);
  const fake = await createFakeRunner(root);
  const pendingRecord = `${JSON.stringify({
    version: 1,
    owner: "herdr-insights-keys",
    bindings: [{ section: "global", key: "ctrl-shift-i", action, sectionExisted: true }],
  }, null, 2)}\n`;

  const recoveryHome = path.join(root, "recovery home");
  await writeTree(recoveryHome, APP_FILES);
  await writeTree(recoveryHome, { "data/insights/keys-install.json": pendingRecord });
  assertSuccess(runInstall({ appHome: recoveryHome, fake, sourceRoot }));
  let keys = await readJson(path.join(recoveryHome, "keys.json"));
  assert.deepEqual(keys.global["ctrl-shift-i"], action, "reinstall applies a pending owned binding");
  const recordFile = path.join(recoveryHome, "data/insights/keys-install.json");
  assert.equal((await readJson(recordFile)).bindings.length, 1);
  assertSuccess(runInstall({ appHome: recoveryHome, fake, sourceRoot }));
  assertSuccess(runUninstall({ appHome: recoveryHome, fake }));
  keys = await readJson(path.join(recoveryHome, "keys.json"));
  assert.equal(keys.global["ctrl-shift-i"], undefined);
  assert.equal(keys.global["ctrl-shift-t"], "tab.new");
  assert.equal(await exists(recordFile), false);

  const emptySource = await createSource(root, DEFAULT_MOD_FILES, "empty keys source");
  const dropHome = path.join(root, "drop home");
  await writeTree(dropHome, APP_FILES);
  await writeTree(dropHome, { "data/insights/keys-install.json": pendingRecord });
  assertSuccess(runInstall({ appHome: dropHome, fake, sourceRoot: emptySource }));
  assert.equal(await exists(path.join(dropHome, "data/insights/keys-install.json")), false,
    "reinstall drops pending ownership whose binding is absent");
  assert.equal((await readJson(path.join(dropHome, "keys.json"))).global["ctrl-shift-i"], undefined);

  const uninstallHome = path.join(root, "uninstall home");
  await writeTree(uninstallHome, APP_FILES);
  await writeTree(uninstallHome, { "data/insights/keys-install.json": pendingRecord });
  const keysBefore = await fs.readFile(path.join(uninstallHome, "keys.json"), "utf8");
  assertSuccess(runUninstall({ appHome: uninstallHome, fake }));
  assert.equal(await fs.readFile(path.join(uninstallHome, "keys.json"), "utf8"), keysBefore);
  assert.equal(await exists(path.join(uninstallHome, "data/insights/keys-install.json")), false);
});

async function createRenameRaceHook(root) {
  const hook = path.join(root, "rename-race-hook.mjs");
  await fs.writeFile(hook, `import fs from "node:fs";
const originalRename = fs.promises.rename;
const originalWriteFile = fs.promises.writeFile;
let fired = false;
fs.promises.rename = async function(source, target, ...rest) {
  const result = await originalRename.call(this, source, target, ...rest);
  if (!fired && typeof target === "string" &&
      target.endsWith(process.env.RACE_TRIGGER_SUFFIX ?? "") &&
      target !== process.env.RACE_KEYS_PATH) {
    fired = true;
    const text = fs.readFileSync(process.env.RACE_EDIT_PATH, "utf8");
    await originalWriteFile.call(fs.promises, process.env.RACE_KEYS_PATH, text, "utf8");
  }
  return result;
};
`);
  return hook;
}

function raceEnvironment(hook, triggerSuffix, keysPath, editPath) {
  const existing = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : "";
  return {
    NODE_OPTIONS: `${existing}--import=${pathToFileURL(hook).href}`,
    RACE_TRIGGER_SUFFIX: triggerSuffix,
    RACE_KEYS_PATH: keysPath,
    RACE_EDIT_PATH: editPath,
  };
}

test("install aborts if keys.json changes before the pending record is committed", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const action = { command: "tab.new", args: { name: "Insights", mod: "insights" } };
  await fs.writeFile(path.join(sourceRoot, "keys.json"), `${JSON.stringify({
    global: { "ctrl-shift-i": action },
  }, null, 2)}\n`);
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);
  const editPath = path.join(root, "edited-keys.json");
  const edited = { global: { "ctrl-shift-t": "tab.new", "ctrl-shift-x": "other.command" } };
  const editedText = `${JSON.stringify(edited, null, 2)}\n`;
  await fs.writeFile(editPath, editedText);
  const hook = await createRenameRaceHook(root);

  const result = runInstall({
    appHome,
    fake,
    sourceRoot,
    env: raceEnvironment(hook, "keys-install.json", path.join(appHome, "keys.json"), editPath),
  });
  assertFailure(result);
  assert.match(result.stderr, /keys\.json changed during install/);
  assert.match(result.stderr, /pending ownership record/);
  assert.equal(await fs.readFile(path.join(appHome, "keys.json"), "utf8"), editedText,
    "the concurrent keys edit is preserved");
  const recordFile = path.join(appHome, "data/insights/keys-install.json");
  assert.equal((await readJson(recordFile)).bindings[0].key, "ctrl-shift-i",
    "the pending ownership record remains recoverable");

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.deepEqual((await readJson(path.join(appHome, "keys.json"))).global["ctrl-shift-i"], action);
  assertSuccess(runUninstall({ appHome, fake }));
  const keys = await readJson(path.join(appHome, "keys.json"));
  assert.equal(keys.global["ctrl-shift-i"], undefined);
  assert.equal(keys.global["ctrl-shift-x"], "other.command");
  assert.equal(await exists(recordFile), false);
});

test("reinstall aborts record-only pruning if keys.json changes first", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const action = { command: "tab.new", args: { name: "Insights", mod: "insights" } };
  const appHome = path.join(root, "app home");
  await writeTree(appHome, APP_FILES);
  const recordFile = path.join(appHome, "data/insights/keys-install.json");
  const pendingRecord = `${JSON.stringify({
    version: 1,
    owner: "herdr-insights-keys",
    bindings: [{ section: "global", key: "ctrl-shift-i", action, sectionExisted: true }],
  }, null, 2)}\n`;
  await writeTree(appHome, { "data/insights/keys-install.json": pendingRecord });
  const fake = await createFakeRunner(root);
  const editPath = path.join(root, "edited-keys.json");
  const edited = { global: { "ctrl-shift-t": "tab.new", "ctrl-shift-x": "other.command" } };
  const editedText = `${JSON.stringify(edited, null, 2)}\n`;
  await fs.writeFile(editPath, editedText);
  const hook = await createRenameRaceHook(root);

  const result = runInstall({
    appHome,
    fake,
    sourceRoot,
    env: raceEnvironment(hook, "install-manifest.json", path.join(appHome, "keys.json"), editPath),
  });
  assertFailure(result);
  assert.match(result.stderr, /keys\.json changed during install/);
  assert.equal(await fs.readFile(path.join(appHome, "keys.json"), "utf8"), editedText);
  assert.equal(await fs.readFile(recordFile, "utf8"), pendingRecord,
    "record-only reconciliation does not run against a stale keys snapshot");

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.equal(await exists(recordFile), false);
  assert.equal((await readJson(path.join(appHome, "keys.json"))).global["ctrl-shift-x"], "other.command");
});

test("async smoke test refuses to open a window without explicit opt-in", async (t) => {
  const root = await temporaryRoot(t);
  const script = fileURLToPath(new URL("./native-async-check.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root,
      HERDR_APP_HOME: path.join(root, "must-not-create"),
      HERDR_APP_BINARY: path.join(root, "must-not-launch") },
    encoding: "utf8",
    shell: false,
    timeout: 10_000,
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /separate Herdr window.*--allow-window/);
  assert.match(result.stderr, /never during installation/);
  assert.deepEqual(await fs.readdir(root), []);
});

function findUnsupportedNode() {
  const candidates = [
    "/usr/local/bin/node",
    "/opt/homebrew/opt/node@20/bin/node",
    "/usr/bin/node",
  ];

  for (const binary of new Set(candidates)) {
    const result = spawnSync(binary, ["--version"], {
      encoding: "utf8",
      shell: false,
      timeout: 10_000,
    });
    if (result.error || result.status !== 0) continue;
    const match = /^v?((?:18|20)\.\d+\.\d+)$/.exec((result.stdout || "").trim());
    if (!match) continue;
    return { binary, version: match[1] };
  }
  return null;
}
