import { loadReader } from "../../src/lazy.ts";

/** Loaded by Pi's own loader; a rejected call surfaces as an extension load error. */
export default async function readerRaceExtension() {
	await Promise.all([1, 2, 3].map(async () => {
		const { readUrls } = await loadReader();
		// No URLs: reaching this validation error proves the module finished loading, offline.
		const error = await readUrls({ query: "", urls: [] } as unknown as Parameters<typeof readUrls>[0])
			.then(() => undefined, (reason: unknown) => reason);
		if (!(error instanceof Error) || !error.message.includes("requires at least one URL")) throw error;
	}));
}
