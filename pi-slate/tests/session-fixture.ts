import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { createAgentSession, DefaultResourceLoader, initTheme, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { withBuiltInRenderers } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/renderers/index.js";

export const slate = fileURLToPath(new URL("../extensions/pi-slate/index.ts", import.meta.url));

/** A real Pi session with Slate and, optionally, another extension's source loaded beside it. */
export async function slateSession(t: TestContext, options: { toolStyle?: string; other?: string; slateFirst?: boolean; tools?: string[] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "slate-session-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "pi-slate.json"), JSON.stringify({ version: 1, surfaces: ["tool-cards"], toolStyle: options.toolStyle }));
  const other = join(dir, "other.ts");
  if (options.other) await writeFile(other, options.other);
  const paths = options.other ? [other, slate] : [slate];
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
    additionalExtensionPaths: options.slateFirst ? paths.reverse() : paths,
  });
  await resourceLoader.reload();
  // Pi exits on any of these, including two extensions registering the same tool.
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(dir), tools: options.tools });
  t.after(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  await session.bindExtensions({ mode: "print" });
  initTheme("dark", false);
  return {
    dir, session,
    extension: () => resourceLoader.getExtensions().extensions.find(({ path }) => path === slate)!,
    /** What Pi's interactive mode uses to draw calls to `name`. */
    renderers: (name: string) => session.extensionRunner.resolveToolRenderers(name, () => withBuiltInRenderers(name, session.getToolDefinition(name)))!,
    owners: () => Object.fromEntries(session.getAllTools().filter(({ name }) => ["read", "edit", "write"].includes(name))
      .map(({ name, sourceInfo }) => [name, sourceInfo.path === other ? "other" : sourceInfo.path === slate ? "slate" : sourceInfo.source])),
  };
}
