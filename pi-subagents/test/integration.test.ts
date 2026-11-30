import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { RunManager } from "../src/runs.ts";
import { presentLaunch } from "../src/tool.ts";
import { git, workspaceRoot } from "../src/workspace.ts";
import { deferred, MemoryStore, plan, temp, until, waitForAbort } from "./helpers.ts";

async function repository(root: string): Promise<void> {
  await git(root, ["init", "-q"]);
  await writeFile(path.join(root, "tracked.txt"), "before\n");
  await git(root, ["add", "tracked.txt"]);
  await git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"]);
}

test("separate Git worktree writers can run concurrently; aliases cannot", { skip: process.platform === "win32" }, async t => {
  const root = await temp(t);
  const repo = path.join(root, "repo"), wtA = path.join(root, "wt-a"), wtB = path.join(root, "wt-b"), linked = path.join(root, "link-a");
  await mkdir(repo); await repository(repo);
  await git(repo, ["worktree", "add", "-qb", "branch-a", wtA]);
  await git(repo, ["worktree", "add", "-qb", "branch-b", wtB]);
  await symlink(wtA, linked);
  const workspaceA = await workspaceRoot(wtA);
  const workspaceB = await workspaceRoot(wtB);

  const store = new MemoryStore();
  const manager = new RunManager({ owner: "test-agent", config: { ...DEFAULT_CONFIG }, store });
  const finish = deferred<void>();
  t.after(async () => { finish.resolve(); await manager.shutdown(); });

  await assert.rejects(manager.launch([
    plan(waitForAbort, { mode: "edit", agent: "worker", cwd: wtA, workspace: workspaceA, task: "A" }),
    plan(waitForAbort, { mode: "edit", agent: "worker", cwd: linked, workspace: await workspaceRoot(linked), task: "alias" }),
  ]), /Conflicting/);
  assert.equal(manager.list().length, 0);

  const [a, b] = await manager.launch([
    plan(async () => {
      await finish.promise;
      return { report: "Evidence from worktree A", toolErrors: 0 };
    }, { mode: "edit", agent: "worker", cwd: wtA, workspace: workspaceA, task: "Add feature A" }),
    plan(async () => {
      await finish.promise;
      return { report: "Evidence from worktree B", toolErrors: 0 };
    }, { mode: "edit", agent: "worker", cwd: wtB, workspace: workspaceB, task: "Add feature B" }),
  ]);
  const receipt = presentLaunch(manager.list());
  assert.notEqual(a, b);
  assert.deepEqual(receipt.runs.map(({ id, cwd, workspace }) => ({ id, cwd, workspace })), [
    { id: a, cwd: wtA, workspace: workspaceA },
    { id: b, cwd: wtB, workspace: workspaceB },
  ]);
  await until(() => [a!, b!].every(id => manager.status(id).state === "running"));
  finish.resolve();
  await Promise.all([manager.settled(a!), manager.settled(b!)]);
  assert.equal(store.reports.get(a!), "Evidence from worktree A");
  assert.equal(store.reports.get(b!), "Evidence from worktree B");
});

test("same-worktree review is admitted only after the writer stops", { skip: process.platform === "win32" }, async t => {
  const root = await temp(t);
  const repo = path.join(root, "repo");
  await mkdir(repo); await repository(repo);
  const workspace = await workspaceRoot(repo);
  const store = new MemoryStore();
  const manager = new RunManager({ owner: "test-agent", config: { ...DEFAULT_CONFIG }, store });
  t.after(() => manager.shutdown());

  const [worker] = await manager.launch([plan(waitForAbort, {
    mode: "edit", agent: "worker", cwd: repo, workspace, task: "Edit tracked.txt",
  })]);
  await assert.rejects(manager.launch([plan(undefined, {
    mode: "inspect", agent: "reviewer", cwd: repo, workspace, task: "Review too early",
  })]), /Conflicting/);
  await manager.stop(worker!);
  assert.equal(manager.status(worker!).state, "cancelled");

  const [reviewer] = await manager.launch([plan(undefined, {
    mode: "inspect", agent: "reviewer", cwd: repo, workspace, task: "Review the working tree",
  })]);
  await manager.settled(reviewer!);
  assert.equal(manager.status(reviewer!).state, "completed");
  assert.equal(manager.status(worker!).state, "cancelled");
});
