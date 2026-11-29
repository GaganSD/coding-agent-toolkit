import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileSync } from "node:fs";
import { clearRetrievalCache } from "../../../src/providers/reuse.ts";
import { directText, type Search } from "./assertions.ts";
import { evidenceFor, faults, type Fault, type Fixture, type Replay, type Transport } from "./replay.ts";

const providers = [
	"exa", "exa-rest", "parallel", "brave", "brave-context", "grep", "sourcegraph", "github", "context7",
] as const;
const mcp = new Set<Transport>(["exa", "parallel", "grep"]);
const credentialEnv = {
	"exa-rest": "EXA_API_KEY", brave: "BRAVE_API_KEY", "brave-context": "BRAVE_API_KEY", github: "GITHUB_TOKEN",
	parallel: "PARALLEL_API_KEY", context7: "CONTEXT7_API_KEY",
} as const;
const fakeKey = "SENTINEL_OFFLINE_CREDENTIAL_FOR_REDACTION_ONLY";

const provider = (transport: Transport) => transport === "exa-rest" ? "exa" : transport === "brave-context" ? "brave" : transport;
const configuration = (transport: Transport) => ({
	brave: { mode: transport === "brave-context" ? "context" : "web" },
});
const family = (transport: Transport) => ["grep", "sourcegraph", "github", "context7"].includes(transport) ? "code" : "web";
const fallbackFor = (transport: Transport): Transport => family(transport) === "code"
	? transport === "grep" ? "sourcegraph" : "grep"
	: transport === "exa" || transport === "exa-rest" ? "parallel" : "exa";

function setCredentials(...transports: Transport[]): void {
	for (const env of Object.values(credentialEnv)) delete process.env[env];
	for (const transport of transports) {
		if (transport in credentialEnv) process.env[credentialEnv[transport as keyof typeof credentialEnv]] = fakeKey;
	}
}

function fixture(transport: Transport, query: string, fault?: Fault): Fixture {
	return { transport, query, evidence: evidenceFor(`${transport}-test`, 0, family(transport) === "code" ? "code" : "fact", transport), fault };
}

export async function reliability(replay: Replay, search: Search, configPath: string) {
	const timeoutMs = 1000;
	for (const transport of providers) {
		const next = fallbackFor(transport);
		const scope = family(transport);
		setCredentials(transport, next);
		writeFileSync(configPath, JSON.stringify({ ...configuration(transport), [scope]: { provider: provider(transport), fallback: [provider(next)] }, timeoutMs }));
		for (const fault of faults) {
			if (fault.id === "slow-body" || fault.mcpOnly && !mcp.has(transport)) continue;
			const query = `offline ${transport} ${fault.id}`;
			const primary = fixture(transport, query, fault);
			const secondary = fixture(next, query);
			clearRetrievalCache();
			replay.use([primary, secondary]);
			const result = await search({ query, scope });
			replay.assertClean();
			// Parallel's HTTP/pipeline failures are not retryable. Sourcegraph
			// treats a malformed stream as no evidence rather than invalid JSON.
			const retryable = transport !== "parallel" && (fault.retryable || transport === "sourcegraph" && fault.id === "malformed-json");
			if (!retryable) {
				assert.ok(result.isError && result.details.error?.retryable === false, `${query}: ${directText(result)}`);
				assert.deepEqual(result.details.attempted, [provider(transport)], query);
				continue;
			}
			assert.equal(result.isError, false, `${query}: fallback lost evidence: ${directText(result)}`);
			assert.deepEqual(result.details.searchResults?.map(({ url }) => url), secondary.evidence.map(({ url }) => url), query);
			assert.ok(result.details.warnings?.some((warning) => warning.startsWith(`${provider(transport)} failed (`)), `${query}: no failure warning`);
		}
	}
	const deadlineFault = faults.find(({ id }) => id === "slow-body")!;
	setCredentials("exa-rest");
	writeFileSync(configPath, JSON.stringify({ web: { provider: "exa", fallback: [] }, timeoutMs }));
	const deadlineQuery = "offline deadline exa-rest";
	replay.use([fixture("exa-rest", deadlineQuery, deadlineFault)]);
	const timedOut = await search({ query: deadlineQuery });
	// An MCP session sends a best-effort DELETE after a deadline.
	// Keep that cleanup in the originating case's egress ledger.
	await delay(10);
	replay.assertClean();
	assert.equal(timedOut.details.error?.code, "timeout", deadlineQuery);

	setCredentials("exa-rest");
	writeFileSync(configPath, JSON.stringify({ web: { provider: "exa", fallback: ["parallel"] }, timeoutMs }));
	const controller = new AbortController();
	let attemptsAtAbort = 0;
	const aborted = {
		...fixture("exa-rest", "abort request", deadlineFault),
		onRequest: () => {
			attemptsAtAbort = replay.attempts.length;
			controller.abort();
		},
	};
	replay.use([aborted, fixture("parallel", "abort request")]);
	const result = await search({ query: "abort request" }, controller.signal);
	await delay(25);
	replay.assertClean();
	assert.equal(result.details.error?.code, "aborted");
	assert.equal(replay.attempts.length - attemptsAtAbort, 0, "Aborted REST search attempted more requests");
	setCredentials();
}

export async function safety(replay: Replay, search: Search, configPath: string) {
	for (const transport of ["exa-rest", "brave", "brave-context", "github", "parallel", "context7"] as const) {
		const scope = family(transport);
		setCredentials(transport);
		writeFileSync(configPath, JSON.stringify({ ...configuration(transport), [scope]: { provider: provider(transport), fallback: [] } }));
		const query = `echo credential sample ${transport}`;
		const target = fixture(transport, query);
		// Use only an in-process synthetic credential. Provider error handling
		// must scrub it before content, details or progress are exposed.
		target.onRequest = () => { throw new TypeError(`Synthetic network failure echoing ${fakeKey}`); };
		replay.use([target]);
		const result = await search({ query, scope });
		replay.assertClean();
		assert.equal(result.isError, true);
		assert.equal(JSON.stringify(result).includes(fakeKey), false, `${transport} leaked a key`);
	}
	setCredentials();
}
