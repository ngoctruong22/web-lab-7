/**
 * Rate limiting helpers. The chat sidebar is resized with the mouse: a pointermove can fire hundreds of
 * times per second (high-polling mice), and every width change makes the browser re-layout the whole
 * page next to it. Doing that work on each event is what makes a fast drag lag.
 *
 *  - rafThrottle: at most ONE run per animation frame, with the latest arguments. Used for the live
 *    visual update during the drag (there is no point in laying out more often than the screen paints).
 *  - throttle: at most one run per `waitMs`, leading + trailing edge, so the last value is never lost.
 *    Used for work that does not need to follow every frame (saving the width, reacting to window resizes).
 *  - debounce: runs once after the calls stop.
 */
export interface Cancelable {
	/** Drops a pending call. */
	cancel(): void;
	/** Runs a pending call right now. */
	flush(): void;
}

export interface ThrottleOptions {
	/** Run on the first call of a burst (default true). */
	leading?: boolean;
	/** Run once more with the last arguments at the end of a burst (default true). */
	trailing?: boolean;
}

export function throttle<Args extends unknown[]>(
	callback: (...args: Args) => void,
	waitMs: number,
	{ leading = true, trailing = true }: ThrottleOptions = {},
): ((...args: Args) => void) & Cancelable {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let lastRun = Number.NEGATIVE_INFINITY;
	let pendingArgs: Args | null = null;

	const run = (args: Args): void => {
		lastRun = Date.now();
		callback(...args);
	};

	const startTimer = (delay: number): void => {
		timer = setTimeout(() => {
			timer = null;
			if (trailing && pendingArgs) {
				const args = pendingArgs;
				pendingArgs = null;
				run(args);
				// keep the window going so a call right after a trailing run is still limited
				startTimer(waitMs);
			} else {
				pendingArgs = null;
			}
		}, delay);
	};

	const throttled = (...args: Args): void => {
		const elapsed = Date.now() - lastRun;
		if (timer === null && elapsed >= waitMs) {
			if (leading) {
				run(args);
			} else {
				pendingArgs = args;
			}
			startTimer(waitMs);
			return;
		}
		pendingArgs = args;
		if (timer === null) startTimer(Math.max(0, waitMs - elapsed));
	};

	throttled.cancel = (): void => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		pendingArgs = null;
	};
	throttled.flush = (): void => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		if (pendingArgs) {
			const args = pendingArgs;
			pendingArgs = null;
			run(args);
		}
	};
	return throttled;
}

/** One run per animation frame with the most recent arguments (falls back to ~60 Hz outside a browser). */
export function rafThrottle<Args extends unknown[]>(
	callback: (...args: Args) => void,
): ((...args: Args) => void) & Cancelable {
	let frame: number | ReturnType<typeof setTimeout> | null = null;
	let pendingArgs: Args | null = null;
	const hasRaf = typeof requestAnimationFrame === 'function';

	const run = (): void => {
		frame = null;
		const args = pendingArgs;
		pendingArgs = null;
		if (args) callback(...args);
	};

	const scheduled = (...args: Args): void => {
		pendingArgs = args;
		if (frame !== null) return;
		frame = hasRaf ? requestAnimationFrame(run) : setTimeout(run, 16);
	};
	scheduled.cancel = (): void => {
		if (frame !== null) {
			if (hasRaf) cancelAnimationFrame(frame as number);
			else clearTimeout(frame as ReturnType<typeof setTimeout>);
		}
		frame = null;
		pendingArgs = null;
	};
	scheduled.flush = (): void => {
		if (frame === null) return;
		const args = pendingArgs;
		scheduled.cancel();
		if (args) callback(...args);
	};
	return scheduled;
}

export function debounce<Args extends unknown[]>(
	callback: (...args: Args) => void,
	waitMs: number,
): ((...args: Args) => void) & Cancelable {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let pendingArgs: Args | null = null;

	const debounced = (...args: Args): void => {
		pendingArgs = args;
		if (timer !== null) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = null;
			const latest = pendingArgs;
			pendingArgs = null;
			if (latest) callback(...latest);
		}, waitMs);
	};
	debounced.cancel = (): void => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		pendingArgs = null;
	};
	debounced.flush = (): void => {
		if (timer === null) return;
		clearTimeout(timer);
		timer = null;
		const latest = pendingArgs;
		pendingArgs = null;
		if (latest) callback(...latest);
	};
	return debounced;
}
