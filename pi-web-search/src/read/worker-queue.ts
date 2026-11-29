let active = false;
const waiters: Array<{
	resolve: (release: () => void) => void;
	reject: (reason: unknown) => void;
	signal?: AbortSignal;
	onAbort: () => void;
}> = [];

/** Serialize large-body buffering and HTML extraction process-wide; waiters leave on abort. */
export async function acquireExtractionSlot(signal?: AbortSignal): Promise<() => void> {
	signal?.throwIfAborted();
	if (!active && waiters.length === 0) {
		active = true;
		return release;
	}
	return new Promise((resolve, reject) => {
		const waiter = {
			resolve,
			reject,
			signal,
			onAbort: () => {
				const index = waiters.indexOf(waiter);
				if (index >= 0) waiters.splice(index, 1);
				reject(signal!.reason);
			},
		};
		signal?.addEventListener("abort", waiter.onAbort, { once: true });
		waiters.push(waiter);
	});
}

function release() {
	const next = waiters.shift();
	if (!next) {
		active = false;
		return;
	}
	next.signal?.removeEventListener("abort", next.onAbort);
	next.resolve(release);
}
