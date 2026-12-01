import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { readCommittedSnapshot } from "../../herdr-insights/mods/insights/collector.mjs";
import { presentationCachePath } from "../../herdr-insights/mods/insights/core/cache.mjs";
import { normalizeConfig } from "../../herdr-insights/mods/insights/core/config.mjs";
import { emptyStore, saveStore } from "../../herdr-insights/mods/insights/core/store.mjs";
import { atomicWriteJson } from "../../herdr-insights/mods/insights/core/util.mjs";

function storeWith(name, generation = 0) {
  const store = emptyStore(normalizeConfig({
    profile: { name },
    sources: [],
  }));
  store.generation = generation;
  store.scan.generation = generation;
  return store;
}

async function context(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  return { root, store: path.join(root, "data", "insights.json") };
}

test("a committed snapshot never serves stale usage after a store replacement with the same mtime", async (t) => {
  const ctx = await context("insights-cache-identity-");
  t.after(() => rm(ctx.root, { recursive: true, force: true }));
  const oldStore = storeWith("OLD");
  await saveStore(ctx.store, oldStore);

  const oldStat = await stat(ctx.store);
  assert.equal((await readCommittedSnapshot(ctx.store)).config.profile.name, "OLD");

  // Simulate a crash after the new store rename but before the cache rename.
  const newStore = JSON.parse(JSON.stringify(oldStore));
  newStore.config.profile.name = "NEW";
  newStore.generation = 1;
  newStore.scan.generation = 1;
  await atomicWriteJson(ctx.store, newStore);
  await utimes(ctx.store, oldStat.atime, oldStat.mtime);
  const snapshot = await readCommittedSnapshot(ctx.store);
  assert.equal(snapshot.config.profile.name, "NEW", "prepare reads the committed NEW store");
  assert.equal(snapshot.scan.generation, 1);
});

test("an unverifiable legacy cache cannot replace committed data", async (t) => {
  const ctx = await context("insights-cache-legacy-");
  t.after(() => rm(ctx.root, { recursive: true, force: true }));
  await saveStore(ctx.store, storeWith("CURRENT"));
  const legacy = JSON.parse(await readFile(presentationCachePath(ctx.store), "utf8"));
  delete legacy.storeFingerprint;
  legacy.version = 1;
  legacy.config.profile.name = "STALE";
  await atomicWriteJson(presentationCachePath(ctx.store), legacy);
  assert.equal((await readCommittedSnapshot(ctx.store)).config.profile.name, "CURRENT");
});

test("a cache write failure does not prevent committing or reading the store", async (t) => {
  const ctx = await context("insights-cache-unwritable-");
  t.after(() => rm(ctx.root, { recursive: true, force: true }));
  await saveStore(ctx.store, storeWith("CURRENT"));
  await rm(presentationCachePath(ctx.store));
  await mkdir(presentationCachePath(ctx.store));
  await saveStore(ctx.store, storeWith("AFTER-FAILURE", 1));
  const committed = await readCommittedSnapshot(ctx.store);
  assert.equal(committed.config.profile.name, "AFTER-FAILURE");
});

test("a committed snapshot can be read through a symlinked store directory", async (t) => {
  const ctx = await context("insights-cache-symlink-");
  t.after(() => rm(ctx.root, { recursive: true, force: true }));
  const real = path.join(ctx.root, "real");
  const linked = path.join(ctx.root, "linked");
  await mkdir(real, { recursive: true });
  await symlink(real, linked);
  const storePath = path.join(linked, "insights.json");
  await saveStore(storePath, storeWith("LINKED"));
  const snapshot = await readCommittedSnapshot(storePath);
  assert.equal(snapshot.config.profile.name, "LINKED");
});
