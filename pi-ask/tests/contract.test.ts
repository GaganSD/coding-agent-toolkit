import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resetAskConfigStore } from "../src/config/store.ts";
import askExtension from "../src/index.ts";
import { fakePi } from "./support/fake-pi.ts";

test("reloading advertises background and expiry according to their independent settings", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-ask-contract-"));
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	t.after(async () => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		resetAskConfigStore();
		await rm(root, { recursive: true, force: true });
	});
	const configDir = join(root, "extensions");
	await mkdir(configDir);

	for (const background of [false, true]) {
		for (const expiry of [false, true]) {
			await writeFile(join(configDir, "pi-ask.json"), JSON.stringify({
				behaviour: { background },
				expiry: { enabled: expiry },
			}));
			const host = fakePi();
			await askExtension(host.pi);
			const tool = host.tools.find(({ name }) => name === "ask_user");
			assert.ok(tool, "Pi receives the ask_user tool");
			const call = tool.parameters.properties;
			const question = call.questions.items.properties;
			const scenario = `background=${background}, expiry=${expiry}`;
			assert.equal("background" in call, background, scenario);
			assert.equal("timeoutSeconds" in call, expiry, scenario);
			assert.equal("fallback" in question, expiry, scenario);
		}
	}
});
