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
    ["keys.json", "{}\n", /keys\.json/],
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
