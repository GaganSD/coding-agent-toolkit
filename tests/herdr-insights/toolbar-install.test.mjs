import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  APP_FILES,
  PACKAGE_ROOT,
  SINGLE_TOOLBAR_CONTENT,
  TOOLBAR_LAYOUT,
  assertFailure,
  assertStagedChecks,
  assertSuccess,
  createFakeRunner,
  createSource,
  exists,
  hash,
  makeEnvironment,
  readJson,
  readLog,
  runInstall,
  runUninstall,
  snapshotTree,
  temporaryRoot,
  writeTree,
} from "./install-fixtures.mjs";

function toolbarButton(layout) {
  const nodes = [];
  const walk = (node) => {
    nodes.push(node);
    for (const child of node?.children ?? []) walk(child);
  };
  walk(layout);
  return nodes.find((node) => node.id === "insights-toolbar-button");
}

function runDistributionInstall(distribution, root, appHome, fake, args = []) {
  return spawnSync(process.execPath, [path.join(distribution, "scripts/install.mjs"), ...args], {
    cwd: distribution,
    env: makeEnvironment(root, appHome, fake),
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
  });
}

function staleRecord(layout = "main-insights", source = "main") {
  return JSON.stringify({
    version: 1,
    owner: "herdr-insights-toolbar",
    source,
    layout,
    hash: "a".repeat(64),
  }) + "\n";
}

function appFilesWithoutLayouts() {
  const { "layouts/main.json": _layout, ...files } = APP_FILES;
  return files;
}

test("the standalone distribution installs the dashboard without touching layouts or toolbar by default", async (t) => {
  const root = await temporaryRoot(t);
  const distribution = path.join(root, "herdr-insights");
  await fs.cp(PACKAGE_ROOT, distribution, { recursive: true });
  const appHome = path.join(root, "app");
  await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
  const fake = await createFakeRunner(root);
  const result = runDistributionInstall(distribution, root, appHome, fake);
  assertSuccess(result);
  assert.match(result.stdout, /herdr-app check passed/);
  const log = await readLog(fake);
  await assertStagedChecks(log, ["insights"], appHome);
  assert.deepEqual((await fs.readdir(path.join(appHome, "mods"))).sort(), ["insights"]);
  assert.equal(await fs.readFile(path.join(appHome, "layouts/main.json"), "utf8"), TOOLBAR_LAYOUT);
  assert.equal(await exists(path.join(appHome, "layouts/main-insights.json")), false);
  assert.equal(await exists(path.join(appHome, "data/insights/toolbar-install.json")), false);
  assert.equal(await exists(path.join(appHome, "keys.json")), false,
    "default installation leaves the person's keys.json untouched");
  assert.ok(!log.some((entry) => entry.args[0] === "do" || entry.args[0] === "status"),
    "default installation never changes layouts or tabs");
});

test("the standalone distribution installs the toolbar button only with --toolbar", async (t) => {
  const root = await temporaryRoot(t);
  const distribution = path.join(root, "herdr-insights");
  await fs.cp(PACKAGE_ROOT, distribution, { recursive: true });
  const appHome = path.join(root, "app");
  await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
  const fake = await createFakeRunner(root);
  const result = runDistributionInstall(distribution, root, appHome, fake, ["--toolbar"]);
  assertSuccess(result);
  assert.match(result.stdout, /herdr-app check passed/);
  const log = await readLog(fake);
  await assertStagedChecks(log, ["insights"], appHome);
  const layout = await readJson(path.join(appHome, "layouts/main-insights.json"));
  assert.deepEqual(toolbarButton(layout).content, SINGLE_TOOLBAR_CONTENT);
  const record = await readJson(path.join(appHome, "data/insights/toolbar-install.json"));
  const text = await fs.readFile(path.join(appHome, "layouts/main-insights.json"), "utf8");
  assert.equal(record.hash, hash(text));
  assert.ok(!log.some((entry) => ["mod.open", "tab.new"].includes(entry.args[1])), "installation does not open Insights");
});

test("reinstall reuses the toolbar clone and uninstall removes that clone", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] }));
  assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] }));
  const log = await readLog(fake);
  assert.equal(log.filter((entry) => entry.args[1] === "layout.clone").length, 1,
    "reinstall must not clone another layout");

  assertSuccess(runUninstall({ appHome, fake }));
  assert.equal(await exists(path.join(appHome, "layouts/main-insights.json")), false);
  assert.equal(await exists(path.join(appHome, "data/insights/toolbar-install.json")), false);
  assert.equal(await fs.readFile(path.join(appHome, "layouts/main.json"), "utf8"), APP_FILES["layouts/main.json"]);
});

test("default reinstall keeps an existing toolbar layout and record unchanged", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] }));
  const layoutFile = path.join(appHome, "layouts/main-insights.json");
  const recordFile = path.join(appHome, "data/insights/toolbar-install.json");
  const layoutBefore = await fs.readFile(layoutFile, "utf8");
  const recordBefore = await fs.readFile(recordFile, "utf8");
  const logBefore = (await readLog(fake)).length;

  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  assert.equal(await fs.readFile(layoutFile, "utf8"), layoutBefore);
  assert.equal(await fs.readFile(recordFile, "utf8"), recordBefore);
  const commands = (await readLog(fake)).slice(logBefore);
  assert.ok(!commands.some((entry) => entry.args[0] === "do" || entry.args[0] === "status"),
    "default reinstall does not clone, switch, or query layouts");

  assertSuccess(runUninstall({ appHome, fake }));
  assert.equal(await exists(layoutFile), false);
  assert.equal(await exists(recordFile), false);
});

test("toolbar refuses unsupported layouts and state symlinks before writing the mod", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const fake = await createFakeRunner(root);
  for (const kind of ["unsupported", "symlink", "state-link", "state-directory-link"]) {
    const appHome = path.join(root, kind);
    await writeTree(appHome, { "layouts/main.json": TOOLBAR_LAYOUT });
    if (kind === "state-link") {
      await fs.mkdir(path.join(appHome, "layouts/.state"));
      await fs.symlink(path.join(sourceRoot, "layouts/other.json"), path.join(appHome, "layouts/.state/main.json"));
    }
    if (kind === "state-directory-link") {
      await fs.symlink(path.join(sourceRoot, "layouts"), path.join(appHome, "layouts/.state"));
    }
    if (kind === "unsupported") await fs.writeFile(path.join(appHome, "layouts/main.json"), '{"id":"root","type":"row","children":[]}');
    if (kind === "symlink") {
      await fs.unlink(path.join(appHome, "layouts/main.json"));
      await fs.symlink(path.join(sourceRoot, "layouts/other.json"), path.join(appHome, "layouts/main.json"));
    }
    const refused = runInstall({ appHome, fake, sourceRoot, extra: ["--force", "--toolbar"] });
    assertFailure(refused);
    assert.match(refused.stderr, /cannot be integrated safely|symbolic link/);
    assert.equal(await exists(path.join(appHome, "mods/insights")), false);
    assert.equal(await exists(path.join(appHome, "layouts/main-insights.json")), false);
  }
});

test("reinstall preserves edited personal layouts and uninstall fails closed before deleting anything", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app");
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] }));
  const layoutFile = path.join(appHome, "layouts/main-insights.json");
  const original = await fs.readFile(layoutFile, "utf8");
  const edited = JSON.parse(original);
  edited.ui_font = "My custom font";
  const custom = JSON.stringify(edited, null, 2) + "\n";
  await fs.writeFile(layoutFile, custom);
  assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] }));
  assert.equal(await fs.readFile(layoutFile, "utf8"), custom);
  const before = await snapshotTree(appHome);
  const refused = runUninstall({ appHome, fake });
  assertFailure(refused);
  assert.match(refused.stderr, /Toolbar layout was edited locally/);
  assert.deepEqual(await snapshotTree(appHome), before);
  await fs.writeFile(layoutFile, original);
  assertSuccess(runUninstall({ appHome, fake }));
  const log = await readLog(fake);
  assert.equal(log.filter((entry) => entry.args[1] === "layout.clone").length, 1);
  assert.deepEqual(log.at(-2).args, ["do", "layout.switch", '{"name":"main"}']);
  assert.deepEqual(log.at(-1).args, ["status"]);
  assert.equal(await fs.readFile(path.join(appHome, "layouts/main.json"), "utf8"), TOOLBAR_LAYOUT);
});

test("toolbar skips layout/state collisions, preserves click state, and can reinstall after uninstall", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app");
  const state = '{"nodes":{"panel":{"hidden":false}},"theme":"ink"}\n';
  await writeTree(appHome, {
    ...APP_FILES,
    "layouts/.state/main.json": state,
    "layouts/main-insights.json": "unowned layout\n",
    "layouts/.state/main-insights-2.json": "unowned click state\n",
  });
  const outside = path.join(root, "outside-state.json");
  await fs.writeFile(outside, "outside state\n");
  await fs.symlink(outside, path.join(appHome, "layouts/.state/main-insights-3.json"));
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] }));
  const recordFile = path.join(appHome, "data/insights/toolbar-install.json");
  assert.equal((await readJson(recordFile)).layout, "main-insights-4");
  const stateFile = path.join(appHome, "layouts/.state/main-insights-4.json");
  assert.equal(await fs.readFile(stateFile, "utf8"), state);
  await fs.writeFile(stateFile, "user's updated click state\n");
  assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] }));
  assert.equal(await fs.readFile(stateFile, "utf8"), "user's updated click state\n");
  assertSuccess(runUninstall({ appHome, fake }));
  assert.equal(await fs.readFile(stateFile, "utf8"), "user's updated click state\n");
  assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] }));
  assert.equal((await readJson(recordFile)).layout, "main-insights-5");
  assert.equal(await fs.readFile(path.join(appHome, "layouts/main-insights.json"), "utf8"), "unowned layout\n");
  assert.equal(await fs.readFile(path.join(appHome, "layouts/.state/main-insights-2.json"), "utf8"), "unowned click state\n");
  assert.equal(await fs.readFile(outside, "utf8"), "outside state\n");
});

test("uninstall verifies the original layout exists and actually became selected", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  for (const fail of ["missing-source", "ignored-switch"]) {
    const appHome = path.join(root, fail);
    await writeTree(appHome, APP_FILES);
    const fake = await createFakeRunner(path.join(root, `${fail}-runner`));
    assertSuccess(runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] }));
    if (fail === "missing-source") await fs.unlink(path.join(appHome, "layouts/main.json"));
    const refused = runUninstall({ appHome, fake, fail });
    assertFailure(refused);
    assert.match(refused.stderr, /Original layout main is missing|Herdr did not leave/);
    assert.equal(await exists(path.join(appHome, "layouts/main-insights.json")), true);
    assert.equal(await exists(path.join(appHome, "mods/insights/main.js")), true);
    assert.equal(await exists(path.join(appHome, "data/insights/toolbar-install.json")), true);
  }
});

test("toolbar ownership records reject traversal and do not overwrite personal files", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const fake = await createFakeRunner(root);
  const appHome = path.join(root, "app");
  await writeTree(appHome, {
    ...APP_FILES,
    "data/insights/toolbar-install.json": JSON.stringify({ version: 1, owner: "herdr-insights-toolbar",
      source: "../escape", layout: "../escape-insights", hash: "a".repeat(64) }),
  });
  const refused = runInstall({ appHome, fake, sourceRoot });
  assertFailure(refused);
  assert.match(refused.stderr, /Invalid toolbar ownership record/);
  assert.equal(await exists(path.join(appHome, "mods/insights")), false);
  assert.deepEqual(await readLog(fake), []);
  assertFailure(runUninstall({ appHome, fake }));
});

test("default install mentions and preserves a toolbar record without inspecting layouts or state", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app");
  const userState = '{"main-insights":"keep"}\n';
  const record = staleRecord();
  await writeTree(appHome, {
    ...APP_FILES,
    "layouts/user.json": '{"id":"user"}\n',
    "layouts/.state/main-insights.json": userState,
    "data/insights/toolbar-install.json": record,
  });
  const fake = await createFakeRunner(root);
  const result = runInstall({ appHome, fake, sourceRoot });
  assertSuccess(result);
  assert.match(result.stdout, /Kept existing toolbar record.*main-insights/i);
  assert.equal(await fs.readFile(path.join(appHome, "data/insights/toolbar-install.json"), "utf8"), record);
  assert.equal(await exists(path.join(appHome, "layouts/main-insights.json")), false);
  assert.equal(await fs.readFile(path.join(appHome, "layouts/user.json"), "utf8"), '{"id":"user"}\n');
  assert.equal(await fs.readFile(path.join(appHome, "layouts/.state/main-insights.json"), "utf8"), userState);
  assert.equal(await fs.readFile(path.join(appHome, "layouts/main.json"), "utf8"), TOOLBAR_LAYOUT);
  assert.ok(!(await readLog(fake)).some((entry) => entry.args[0] === "do"));
});

test("default install succeeds when layouts is a symlink, with and without a toolbar record", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const fake = await createFakeRunner(root);
  for (const withRecord of [false, true]) {
    const appHome = path.join(root, withRecord ? "app-stale" : "app-clean");
    const dotfiles = path.join(root, withRecord ? "dotfiles-stale" : "dotfiles-clean");
    await writeTree(dotfiles, {
      "layouts/main.json": TOOLBAR_LAYOUT,
      "layouts/user.json": '{"id":"user"}\n',
    });
    await writeTree(appHome, appFilesWithoutLayouts());
    await fs.symlink(path.join(dotfiles, "layouts"), path.join(appHome, "layouts"));
    const record = staleRecord();
    if (withRecord) {
      await writeTree(appHome, { "data/insights/toolbar-install.json": record });
    }
    const result = runInstall({ appHome, fake, sourceRoot });
    assertSuccess(result);
    assert.equal((await fs.lstat(path.join(appHome, "layouts"))).isSymbolicLink(), true);
    assert.equal(await fs.readFile(path.join(dotfiles, "layouts/main.json"), "utf8"), TOOLBAR_LAYOUT);
    assert.equal(await fs.readFile(path.join(dotfiles, "layouts/user.json"), "utf8"), '{"id":"user"}\n');
    assert.equal(await exists(path.join(dotfiles, "layouts/main-insights.json")), false);
    if (withRecord) {
      assert.match(result.stdout, /Kept existing toolbar record.*main-insights/i);
      assert.equal(await fs.readFile(path.join(appHome, "data/insights/toolbar-install.json"), "utf8"), record);
    } else {
      assert.equal(await exists(path.join(appHome, "data/insights/toolbar-install.json")), false);
    }
  }
});

test("--toolbar repairs a stale record and preserves existing layouts and click state", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app");
  const userState = '{"main-insights":"keep"}\n';
  await writeTree(appHome, {
    ...APP_FILES,
    "layouts/user.json": '{"id":"user"}\n',
    "layouts/.state/main-insights.json": userState,
    "data/insights/toolbar-install.json": staleRecord(),
  });
  const fake = await createFakeRunner(root);
  const result = runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] });
  assertSuccess(result);
  assert.match(result.stderr, /Stale toolbar record.*main-insights.*missing/i);
  const record = await readJson(path.join(appHome, "data/insights/toolbar-install.json"));
  assert.equal(record.layout, "main-insights-2");
  assert.equal(await exists(path.join(appHome, "layouts/main-insights-2.json")), true);
  assert.equal(await exists(path.join(appHome, "layouts/main-insights.json")), false);
  assert.equal(await fs.readFile(path.join(appHome, "layouts/.state/main-insights.json"), "utf8"), userState);
  assert.equal(await fs.readFile(path.join(appHome, "layouts/user.json"), "utf8"), '{"id":"user"}\n');
  assert.equal(await fs.readFile(path.join(appHome, "layouts/main.json"), "utf8"), TOOLBAR_LAYOUT);
});

test("--toolbar stale repair prefers the recorded source, then main, when status reports the missing layout", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const fake = await createFakeRunner(root);
  for (const [kind, expectedSource] of [["source", "custom"], ["main", "main"]]) {
    const appHome = path.join(root, `app-${kind}`);
    const customLayout = `${JSON.stringify({ ...JSON.parse(TOOLBAR_LAYOUT), theme: "custom-theme" })}\n`;
    await writeTree(appHome, {
      ...APP_FILES,
      ...(kind === "source" ? { "layouts/custom.json": customLayout } : {}),
      "data/insights/toolbar-install.json": staleRecord("custom-insights", "custom"),
    });
    const realHome = await fs.realpath(appHome);
    const switched = spawnSync(fake.runner, ["do", "layout.switch", JSON.stringify({ name: "custom-insights" })], {
      env: makeEnvironment(root, realHome, fake), encoding: "utf8", timeout: 30_000,
    });
    assertSuccess(switched);
    const result = runInstall({ appHome, fake, sourceRoot, extra: ["--toolbar"] });
    assertSuccess(result);
    assert.match(result.stderr, /Stale toolbar record.*custom-insights.*missing/i);
    const record = await readJson(path.join(appHome, "data/insights/toolbar-install.json"));
    assert.equal(record.source, expectedSource);
    assert.equal(record.layout, `${expectedSource}-insights`);
    assert.equal(await exists(path.join(appHome, `layouts/${expectedSource}-insights.json`)), true);
    if (kind === "source") {
      const layout = await readJson(path.join(appHome, "layouts/custom-insights.json"));
      assert.equal(layout.theme, "custom-theme");
      assert.deepEqual(toolbarButton(layout).content, SINGLE_TOOLBAR_CONTENT);
    }
  }
});

test("uninstall clears a stale toolbar record without touching layouts or state", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const appHome = path.join(root, "app");
  const userState = '{"main-insights":"keep"}\n';
  await writeTree(appHome, APP_FILES);
  const fake = await createFakeRunner(root);
  assertSuccess(runInstall({ appHome, fake, sourceRoot }));
  await writeTree(appHome, {
    "layouts/user.json": '{"id":"user"}\n',
    "layouts/.state/main-insights.json": userState,
    "data/insights/toolbar-install.json": staleRecord(),
  });
  const result = runUninstall({ appHome, fake });
  assertSuccess(result);
  assert.match(result.stderr, /Stale toolbar record.*main-insights.*missing/i);
  assert.equal(await exists(path.join(appHome, "data/insights/toolbar-install.json")), false);
  assert.equal(await exists(path.join(appHome, "layouts/main-insights.json")), false);
  assert.equal(await fs.readFile(path.join(appHome, "layouts/user.json"), "utf8"), '{"id":"user"}\n');
  assert.equal(await fs.readFile(path.join(appHome, "layouts/.state/main-insights.json"), "utf8"), userState);
  assert.ok(!(await readLog(fake)).some((entry) => entry.args[0] === "do"));
});

test("uninstall succeeds when layouts is a symlink, with and without a stale toolbar record", async (t) => {
  const root = await temporaryRoot(t);
  const sourceRoot = await createSource(root);
  const fake = await createFakeRunner(root);
  for (const withRecord of [false, true]) {
    const appHome = path.join(root, withRecord ? "uninstall-stale" : "uninstall-clean");
    const dotfiles = path.join(root, withRecord ? "dotfiles-uninstall-stale" : "dotfiles-uninstall-clean");
    await writeTree(dotfiles, {
      "layouts/main.json": TOOLBAR_LAYOUT,
      "layouts/user.json": '{"id":"user"}\n',
    });
    await writeTree(appHome, appFilesWithoutLayouts());
    await fs.symlink(path.join(dotfiles, "layouts"), path.join(appHome, "layouts"));
    assertSuccess(runInstall({ appHome, fake, sourceRoot }));
    if (withRecord) {
      await writeTree(appHome, { "data/insights/toolbar-install.json": staleRecord() });
    }
    const result = runUninstall({ appHome, fake });
    assertSuccess(result);
    assert.equal((await fs.lstat(path.join(appHome, "layouts"))).isSymbolicLink(), true);
    assert.equal(await fs.readFile(path.join(dotfiles, "layouts/main.json"), "utf8"), TOOLBAR_LAYOUT);
    assert.equal(await fs.readFile(path.join(dotfiles, "layouts/user.json"), "utf8"), '{"id":"user"}\n');
    assert.equal(await exists(path.join(dotfiles, "layouts/main-insights.json")), false);
    assert.equal(await exists(path.join(appHome, "mods/insights")), false);
    if (withRecord) {
      assert.match(result.stderr, /Stale toolbar record.*main-insights.*missing/i);
    }
    assert.equal(await exists(path.join(appHome, "data/insights/toolbar-install.json")), false);
  }
});
