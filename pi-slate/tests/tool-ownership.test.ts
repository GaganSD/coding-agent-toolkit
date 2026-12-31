import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import test, { type TestContext } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { ToolExecutionComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { slateSession } from "./session-fixture.ts";

const DIFF = /diff · .*\+1 -1/;

/** Another extension that owns `names`, with its own argument name and optionally its own cards. */
const owner = (names: string[], { cards = true, late = false } = {}) => `
import { Text } from "@earendil-works/pi-tui";
export default function (pi) {
  const register = () => { for (const name of ${JSON.stringify(names)}) pi.registerTool({
    name, label: name, description: "foreign", parameters: { type: "object", properties: { file: { type: "string" } } },
    async execute() { return { content: [{ type: "text", text: "foreign " + name }], details: { patch: "@@ -1 +1 @@\\n-a\\n+b\\n" } }; },
    ${cards ? 'renderCall: () => new Text("foreign call", 0, 0), renderResult: () => new Text("foreign card", 0, 0),' : ""}
  }); };
  ${late ? 'pi.on("session_start", register)' : "register()"};
}`;

async function start(t: TestContext, options: Parameters<typeof slateSession>[1]) {
  const f = await slateSession(t, options);
  const run = async (name: string, args: Record<string, unknown>) => {
    const result = await f.session.getToolDefinition(name)!.execute(name, args, undefined, undefined, { cwd: f.dir, mode: "tui" } as ExtensionToolContext);
    const host = () => {
      const component = new ToolExecutionComponent(name, name, args, {}, f.renderers(name) as never, { requestRender() {} } as TUI, f.dir);
      component.setArgsComplete(); component.markExecutionStarted();
      component.updateResult({ ...result, isError: false } as never);
      return component;
    };
    return { result, host, text: (component = host()) => component.render(100).map(stripVTControlCharacters).join("\n") };
  };
  return { ...f, run };
}

for (const [names, slateFirst, toolStyle] of [
  [["read", "edit", "write"], true, "claudecode"], [["read", "edit", "write"], false, "claudecode"],
  [["read", "edit", "write"], true, "default"], [["read", "edit", "write"], false, "default"],
  [["edit"], true, "claudecode"], [["write"], true, "claudecode"],
] as const) {
  test(`${names.join("+")} from an extension loaded ${slateFirst ? "after" : "before"} Slate stays its own (${toolStyle})`, async (t) => {
    const f = await start(t, { other: owner([...names]), slateFirst, toolStyle });
    assert.deepEqual(f.owners(), { read: "builtin", edit: "builtin", write: "slate", ...Object.fromEntries(names.map(name => [name, "other"])) });
    for (const name of names) {
      const call = await f.run(name, { file: "demo.ts" });
      assert.deepEqual(call.result.content, [{ type: "text", text: `foreign ${name}` }]);
      if (toolStyle === "claudecode") assert.match(call.text(), new RegExp(`${name} \\(demo\\.ts\\)`, "i"));
      // Claude Code style collapses reads to a line count.
      if (toolStyle === "default" || name !== "read") assert.match(call.text(), /foreign card/);
    }
    await writeFile(join(f.dir, "own.ts"), "old\n");
    const own = { edit: { path: "own.ts", edits: [{ oldText: "old", newText: "mid" }] }, write: { path: "own.ts", content: "new\n" } };
    for (const name of ["edit", "write"] as const) if (!(names as readonly string[]).includes(name)) assert.match((await f.run(name, own[name])).text(), DIFF);
  });
}

test("a tool that inherits Pi's edit card gets Slate's diff, expanded and collapsed again", async (t) => {
  const f = await start(t, { other: owner(["edit"], { cards: false }) });
  const call = await f.run("edit", { file: "demo.ts" });
  const host = call.host();
  for (const expanded of [true, false]) {
    host.setExpanded(expanded);
    assert.match(call.text(host), DIFF);
  }
});

test("reload redraws existing diffs before session_start", async (t) => {
  const f = await start(t, {});
  await writeFile(join(f.dir, "own.ts"), "old\n");
  const calls = [
    await f.run("write", { path: "own.ts", content: "new\n" }),
    await f.run("edit", { path: "own.ts", edits: [{ oldText: "new", newText: "newer" }] }),
  ];
  await f.session.reload({ beforeSessionStart: async () => {
    assert.equal(f.owners().write, "builtin");
    for (const call of calls) assert.match(call.text(), DIFF);
  } });
  assert.equal(f.owners().write, "slate");
  for (const call of calls) assert.match(call.text(), DIFF);
});

test("a write tool registered at session_start by an earlier extension stays its own across reload", async (t) => {
  const f = await start(t, { other: owner(["write"], { late: true }) });
  const call = await f.run("write", { file: "demo.ts" });
  await f.session.reload({ beforeSessionStart: async () => { call.text(); } });
  assert.equal(f.owners().write, "other");
  assert.equal(f.extension().tools.size, 0);
});

test("registering write does not switch a disabled tool back on", async (t) => {
  const f = await start(t, { tools: ["read", "write"], other: 'export default pi => pi.on("session_start", () => pi.setActiveTools(["read"]));' });
  assert.equal(f.owners().write, "slate");
  assert.deepEqual(f.session.getActiveToolNames(), ["read"]);
});
