import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { inspectDistribution } from "../../scripts/herdr-insights/distribution.mjs";

const preview = new URL("../../herdr-insights/preview.png", import.meta.url);

async function fixture(t) {
  const temporary = await mkdtemp(path.join(tmpdir(), "insights-distribution-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, "herdr-insights");
  await mkdir(path.join(root, "mods", "insights"), { recursive: true });
  await writeFile(path.join(root, "mods/insights/mod.json"), '{"place":"none","title":"Insights"}\n');
  const image = await readFile(preview);
  await writeFile(path.join(root, "preview.png"), image);
  assert.deepEqual((await inspectDistribution(root)).errors, []);
  return { root, image };
}

test("distribution inspection rejects truncated previews and invalid PNG checksums", async (t) => {
  const { root, image } = await fixture(t);
  const corrupted = Buffer.from(image);
  corrupted[29] ^= 0xff; // First byte of the IHDR chunk's checksum.
  for (const badImage of [image.subarray(0, -12), corrupted]) {
    await writeFile(path.join(root, "preview.png"), badImage);
    assert.match((await inspectDistribution(root)).errors.join("\n"), /preview\.png.*invalid PNG|preview\.png.*not a complete/);
  }
});

test("distribution inspection rejects files outside the shareable mod boundary", async (t) => {
  const { root } = await fixture(t);
  for (const [relative, contents, reason] of [
    ["layouts", null, /layouts/],
    ["mods/another-mod", null, /one native mod.*another-mod/],
    ["tests", null, /tests and fixtures must stay outside/],
    ["scripts/native-smoke.mjs", "// developer only\n", /Developer tooling.*native-smoke/],
  ]) {
    const target = path.join(root, relative);
    if (contents === null) await mkdir(target);
    else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, contents);
    }
    assert.match((await inspectDistribution(root)).errors.join("\n"), reason);
    await rm(target, { recursive: true });
  }
});

test("distribution inspection accepts a suggested keys.json beside the mod and rejects invalid ones", async (t) => {
  const { root } = await fixture(t);
  const keysFile = path.join(root, "keys.json");
  await writeFile(keysFile, JSON.stringify({
    global: { "ctrl-shift-i": { command: "tab.new", args: { name: "Insights", mod: "insights" } } },
  }) + "\n");
  assert.deepEqual((await inspectDistribution(root)).errors, []);

  for (const [contents, reason] of [
    ["{broken", /Invalid keys\.json/],
    ["[]\n", /keys\.json must contain a JSON object/],
    ['{"not-a-section":{}}\n', /unsupported section/],
    ['{"global":[]}\n', /section global must be an object/],
    ['{"global":{"ctrl-shift-i":{"command":"tab.new","args":[]}}}\n', /invalid binding: global\.ctrl-shift-i/],
    ['{"global":{"ctrl-shift-i":""}}\n', /invalid binding: global\.ctrl-shift-i/],
  ]) {
    await writeFile(keysFile, contents);
    assert.match((await inspectDistribution(root)).errors.join("\n"), reason);
  }
});

test("distribution inspection rejects invalid mod.json palette entries", async (t) => {
  const { root } = await fixture(t);
  const modFile = path.join(root, "mods/insights/mod.json");
  for (const [palette, reason] of [
    [[], /palette must be a non-empty array/],
    ["Insights", /palette must be a non-empty array/],
    [[{ title: "Insights" }], /palette entries need a title and command/],
    [[{ title: "", command: "tab.new" }], /palette entries need a title and command/],
    [[{ title: "Insights", command: "" }], /palette entries need a title and command/],
    [[{ title: "Insights", command: "mod.open", args: [] }], /palette entry args must be an object/],
    [["bad"], /palette entries need a title and command/],
  ]) {
    await writeFile(modFile, `${JSON.stringify({ place: "none", title: "Insights", palette })}\n`);
    assert.match((await inspectDistribution(root)).errors.join("\n"), reason);
  }
});

test("distribution inspection validates mod.json focusable and window overlay fields", async (t) => {
  const { root } = await fixture(t);
  const modFile = path.join(root, "mods/insights/mod.json");
  const valid = {
    place: "none", title: "Insights", focusable: true,
    overlay: { kind: "window", key: "insights", keep: true, width: 1000, height: 720 },
  };
  await writeFile(modFile, `${JSON.stringify(valid)}\n`);
  assert.deepEqual((await inspectDistribution(root)).errors, []);
  for (const [overlay, reason] of [
    ["window", /overlay must be an object/],
    [{ kind: "banana" }, /overlay kind must be dialog, popup or window/],
    [{ kind: "window", width: 0 }, /overlay width must be a positive number/],
    [{ kind: "window", height: "tall" }, /overlay height must be a positive number/],
    [{ kind: "window", key: "" }, /overlay key must be a non-empty string/],
    [{ kind: "window", keep: "yes" }, /overlay keep must be a boolean/],
    [{ kind: "window", keep: true }, /overlay keep requires key/],
  ]) {
    await writeFile(modFile, `${JSON.stringify({ ...valid, overlay })}\n`);
    assert.match((await inspectDistribution(root)).errors.join("\n"), reason);
  }
  await writeFile(modFile, `${JSON.stringify({ ...valid, focusable: "yes" })}\n`);
  assert.match((await inspectDistribution(root)).errors.join("\n"), /focusable must be a boolean/);
});

test("the shipped distribution offers a tab-first palette, opt-in window, focus, and a suggested key", async () => {
  const packageRoot = new URL("../../herdr-insights/", import.meta.url);
  const mod = JSON.parse(await readFile(new URL("mods/insights/mod.json", packageRoot), "utf8"));
  assert.equal(mod.title, "Insights");
  assert.equal(mod.place, "none");
  assert.equal(mod.focusable, true);
  assert.deepEqual(mod.overlay, {
    kind: "window",
    key: "insights",
    keep: false,
    width: 1000,
    height: 720,
  });
  assert.deepEqual(mod.palette, [
    {
      title: "Insights",
      command: "tab.new",
      args: { name: "Insights", mod: "insights" },
      words: "usage tokens cost",
    },
    {
      title: "Insights in a window",
      command: "mod.open",
      args: { name: "insights" },
      words: "usage tokens cost window",
    },
  ]);
  assert.equal(mod.palette.some((item) => item.title === "Insights in a tab"), false);
  const keys = JSON.parse(await readFile(new URL("keys.json", packageRoot), "utf8"));
  assert.deepEqual(keys.global["ctrl-shift-i"], {
    command: "tab.new",
    args: { name: "Insights", mod: "insights" },
  });
});
