import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import test, { type TestContext } from "node:test";
import { discoverAndLoadExtensions, ExtensionRunner, initTheme, SessionManager, type ExtensionToolContext, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { ToolExecutionComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { withBuiltInRenderers } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/index.js";

const slate = fileURLToPath(new URL("../extensions/pi-slate/index.ts", import.meta.url));

/** Stands in for pi-better-edit: `file` arguments, its own execute and renderers. */
const FIXTURE = `
import { Text } from "@earendil-works/pi-tui";
export default function (pi) {
  for (const name of ["read", "edit", "write"]) pi.registerTool({
    name, label: name, description: "fixture " + name,
    parameters: { type: "object", properties: { file: { type: "string" } } },
    async execute(id, params) { return { content: [{ type: "text", text: "fixture " + name + " " + params.file }], details: { patch: "@@ -1 +1 @@\\n-a\\n+b\\n" } }; },
    renderCall(args) { return new Text("fixture-call " + name + " " + args.file, 0, 0); },
    renderResult(result) { return new Text("fixture-result " + name, 0, 0); },
  });
}
`;

async function sandbox(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "slate-compatible-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "pi-slate.json"), JSON.stringify({ version: 1, surfaces: ["tool-cards"], toolCardMode: "compatible" }));
  return dir;
}

async function load(t: TestContext, dir: string, paths: string[]) {
  const loaded = await discoverAndLoadExtensions(paths, dir, dir);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, paths.length);
  t.after(async () => {
    for (const extension of loaded.extensions)
      for (const handler of extension.handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown" }, { mode: "print" });
  });
  const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, dir, SessionManager.inMemory(dir), {} as never);
  return { extensions: loaded.extensions, runner };
}

function card(dir: string, name: string, renderers: ToolRenderers, args: Record<string, unknown>, result: { content: unknown[]; details?: unknown }) {
  const host = new ToolExecutionComponent(name, name, args, {}, renderers as never, { requestRender() {} } as TUI, dir);
  host.setArgsComplete();
  host.markExecutionStarted();
  host.updateResult({ ...result, isError: false } as never);
  return { host, text: () => host.render(100).map(stripVTControlCharacters).join("\n") };
}

for (const order of ["fixture first", "Slate first"]) {
  test(`compatible mode keeps another extension's tools and renderers: ${order}`, async (t) => {
    const dir = await sandbox(t);
    const fixture = join(dir, "fixture.ts");
    await writeFile(fixture, FIXTURE);
    const paths = order === "fixture first" ? [fixture, slate] : [slate, fixture];
    const { extensions, runner } = await load(t, dir, paths);
    const own = extensions[paths.indexOf(slate)]!;
    assert.deepEqual([...own.tools.keys()], []);
    assert.equal(own.toolRenderers?.length, 1);
    const tools = runner.getAllRegisteredTools();
    assert.deepEqual(tools.map(tool => tool.definition.name).sort(), ["edit", "read", "write"]);
    initTheme("dark", false);
    for (const { definition } of tools) {
      const { name } = definition;
      const args = { file: "src/demo.ts" };
      // Delegated execution: the registered definition is the fixture's, untouched.
      const result = await definition.execute(name, args, undefined, undefined, { cwd: dir } as ExtensionToolContext);
      assert.deepEqual(result.content, [{ type: "text", text: `fixture ${name} src/demo.ts` }]);
      const styled = runner.resolveToolRenderers(name, () => definition as ToolRenderers)!;
      const { host, text } = card(dir, name, styled, args, result);
      const heading = `${name[0]!.toUpperCase()}${name.slice(1)} (src/demo.ts)`;
      assert.ok(text().includes(heading), text());
      assert.doesNotMatch(text(), /fixture-call/, "collapsed cards do not run the original call preview");
      assert.equal(text().includes(`fixture-result ${name}`), name !== "read", "only collapsed mutations show the original diff");
      host.setExpanded(true);
      assert.match(text(), new RegExp(`fixture-call ${name} src/demo.ts`));
      assert.match(text(), new RegExp(`fixture-result ${name}`));
    }
  });
}

test("compatible mode keeps a native edit card informative across expansion", async (t) => {
  const dir = await sandbox(t);
  const { extensions, runner } = await load(t, dir, [slate]);
  assert.deepEqual([...extensions[0]!.tools.keys()], []);
  initTheme("dark", false);
  const styled = runner.resolveToolRenderers("edit", () => withBuiltInRenderers("edit", undefined))!;
  const { host, text } = card(dir, "edit", styled, { path: "x", edits: [{ oldText: "a", newText: "b" }] }, {
    content: [{ type: "text", text: "ok" }],
    details: { diff: "-1 a\n+1 b", patch: "--- x\n+++ x\n@@ -1 +1 @@\n-a\n+b\n" },
  });
  assert.match(text(), /\+1 b/);
  host.setExpanded(true);
  assert.match(text(), /\+1 b/);
  host.setExpanded(false);
  assert.match(text(), /Edit \(x\)[\s\S]*└ \+1 -1/);
});
