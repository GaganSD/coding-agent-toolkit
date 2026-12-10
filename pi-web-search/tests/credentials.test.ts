import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	removeApiKey,
	resolveCredential,
	storeApiKey,
} from "../src/env.ts";

async function tempAuthFile(
	contents: unknown,
	run: (authPath: string) => Promise<void> | void,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi-web-search-auth-"));
	const authPath = join(dir, "auth.json");
	try {
		await writeFile(authPath, JSON.stringify(contents), "utf-8");
		await run(authPath);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("credential resolution prefers the first nonblank alias, then the trimmed stored key", async () => {
	await tempAuthFile({ github: { type: "api_key", key: " stored " } }, async (authPath) => {
		assert.deepEqual(resolveCredential("github", {
			authPath, env: { GITHUB_TOKEN: " primary ", GH_TOKEN: "secondary" },
		}), { key: "primary", source: "env", name: "GITHUB_TOKEN" });
		assert.deepEqual(resolveCredential("github", {
			authPath, env: { GITHUB_TOKEN: "   ", GH_TOKEN: " secondary " },
		}), { key: "secondary", source: "env", name: "GH_TOKEN" });
		assert.deepEqual(resolveCredential("github", {
			authPath, env: { GITHUB_TOKEN: "   " },
		}), { key: "stored", source: "auth", name: "github" });
		await writeFile(authPath, '{"github":{"type":"api_key","key":"   "}}');
		assert.equal(resolveCredential("github", { authPath, env: {} }), undefined);
		await rm(authPath);
		assert.equal(resolveCredential("github", { authPath, env: {} }), undefined);
		assert.equal(await removeApiKey("github", authPath), false);
	});
});

test("storeApiKey merges one literal key and leaves other entries", async () => {
	await tempAuthFile({ openai: { type: "api_key", key: "keep" } }, async (authPath) => {
		await storeApiKey("exa", "  new-key  ", authPath);
		assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), {
			openai: { type: "api_key", key: "keep" },
			exa: { type: "api_key", key: "new-key" },
		});
	});
});

test("a malformed auth file is never overwritten", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-web-search-auth-"));
	const authPath = join(dir, "auth.json");
	try {
		await writeFile(authPath, "{ broken", "utf-8");
		await assert.rejects(storeApiKey("exa", "secret", authPath), /malformed/);
		assert.equal(await readFile(authPath, "utf-8"), "{ broken");
		await assert.rejects(removeApiKey("exa", authPath), /malformed/);
		assert.equal(await readFile(authPath, "utf-8"), "{ broken");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("stored-key helpers cannot override or delete a Pi-managed credential", async () => {
	const managed = { exa: { type: "oauth", access: "unchanged" } };
	await tempAuthFile(managed, async (authPath) => {
		await assert.rejects(storeApiKey("exa", "replacement", authPath), /managed by Pi/);
		assert.equal(await removeApiKey("exa", authPath), false);
		assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), managed);
	});
});

test("literal-key helpers reject commands and references and leave existing expressions untouched", async () => {
	const managed = { exa: { type: "api_key", key: "!managed-command" }, brave: { type: "api_key", key: "$BRAVE_SECRET" } };
	await tempAuthFile(managed, async (authPath) => {
		for (const key of ["!command", "$OPTIONAL_KEY", "prefix-${OPTIONAL_KEY}", "$$escape", "$!escape"]) {
			await assert.rejects(storeApiKey("parallel", key, authPath), /literal API key/);
		}
		for (const id of ["exa", "brave"] as const) {
			assert.equal(resolveCredential(id, { authPath, env: {} }), undefined);
			await assert.rejects(storeApiKey(id, "replacement", authPath), /managed by Pi/);
			assert.equal(await removeApiKey(id, authPath), false);
		}
		assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")), managed);
	});
});

test("replacing and removing a literal key preserve sibling credential fields", async () => {
	const siblings = { type: "api_key", env: { SHARED: "keep" }, metadata: { another: true } };
	await tempAuthFile({ exa: { ...siblings, key: "old" } }, async (path) => {
		await storeApiKey("exa", "new", path);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { exa: { ...siblings, key: "new" } });
		assert.equal(await removeApiKey("exa", path), true);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { exa: siblings });
		await storeApiKey("exa", "restored", path);
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { exa: { ...siblings, key: "restored" } });
	});
});
