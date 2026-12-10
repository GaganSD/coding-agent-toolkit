import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_PATH_ENV_VAR } from "../../src/providers/config.ts";

export async function withConfigFile(contents: unknown, run: (path: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pi-web-search-config-"));
	const path = join(dir, "web-search.json");
	const previous = process.env[CONFIG_PATH_ENV_VAR];
	try {
		await writeFile(path, typeof contents === "string" ? contents : JSON.stringify(contents));
		process.env[CONFIG_PATH_ENV_VAR] = path;
		await run(path);
	} finally {
		if (previous === undefined) delete process.env[CONFIG_PATH_ENV_VAR];
		else process.env[CONFIG_PATH_ENV_VAR] = previous;
		await rm(dir, { recursive: true, force: true });
	}
}
