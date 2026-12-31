/**
 * Pi loads extensions through jiti, which hands a second import() of a module
 * that is still evaluating its half-initialized exports. Parallel tool calls
 * must therefore share one import promise. A failed load can be retried.
 */
function shared<T>(load: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | undefined;
	return () => pending ??= load().catch((error: unknown) => {
		pending = undefined;
		throw error;
	});
}

export const loadExecute = shared(() => import("./execute.ts"));
export const loadReader = shared(() => import("./read/index.ts"));
