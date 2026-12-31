/**
 * Pi loads extensions through jiti, which hands a second import() of a module
 * that is still evaluating its half-initialized exports. Concurrent calls
 * must therefore share one import promise. Failures stay cached too: jiti would
 * answer a retry with the same half-initialized module and hide the real error.
 */
function shared<T>(load: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | undefined;
	return () => pending ??= load();
}

export const loadExecute = shared(() => import("./execute.ts"));
export const loadReader = shared(() => import("./read/index.ts"));
export const loadPanel = shared(() => import("./ui/panel.ts"));
export const loadSummary = shared(() => import("./ui/summary.ts"));
