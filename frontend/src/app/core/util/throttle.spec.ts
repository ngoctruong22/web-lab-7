import { debounce, rafThrottle, throttle } from './throttle';

describe('throttle', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('runs the first call at once and at most once per window afterwards', () => {
		const spy = vi.fn();
		const limited = throttle(spy, 100);

		limited(1);
		expect(spy).toHaveBeenCalledTimes(1);
		for (let i = 2; i <= 50; i += 1) {
			vi.advanceTimersByTime(5); // 250 ms of "mouse moves"
			limited(i);
		}
		// leading call + one per 100 ms window: nowhere near 50 calls
		expect(spy.mock.calls.length).toBeLessThanOrEqual(4);
		expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
	});

	it('never loses the last value (trailing edge)', () => {
		const spy = vi.fn();
		const limited = throttle(spy, 100);
		limited('a');
		limited('b');
		limited('c');
		expect(spy).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(100);
		expect(spy).toHaveBeenCalledTimes(2);
		expect(spy).toHaveBeenLastCalledWith('c');
		vi.advanceTimersByTime(500);
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it('supports trailing-only and leading-only', () => {
		const trailing = vi.fn();
		const t = throttle(trailing, 50, { leading: false });
		t(1);
		t(2);
		expect(trailing).not.toHaveBeenCalled();
		vi.advanceTimersByTime(50);
		expect(trailing).toHaveBeenCalledOnce();
		expect(trailing).toHaveBeenCalledWith(2);

		const leading = vi.fn();
		const l = throttle(leading, 50, { trailing: false });
		l(1);
		l(2);
		vi.advanceTimersByTime(200);
		expect(leading).toHaveBeenCalledOnce();
		expect(leading).toHaveBeenCalledWith(1);
	});

	it('is usable again after a quiet period', () => {
		const spy = vi.fn();
		const limited = throttle(spy, 100);
		limited(1);
		vi.advanceTimersByTime(1000);
		limited(2);
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it('cancel drops the pending call and flush runs it immediately', () => {
		const spy = vi.fn();
		const limited = throttle(spy, 100);
		limited(1);
		limited(2);
		limited.cancel();
		vi.advanceTimersByTime(300);
		expect(spy).toHaveBeenCalledTimes(1);

		limited(3);
		limited(4);
		limited.flush();
		expect(spy).toHaveBeenLastCalledWith(4);
	});
});

describe('rafThrottle', () => {
	let frames: FrameRequestCallback[];
	beforeEach(() => {
		frames = [];
		vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
			frames.push(callback),
		);
		vi.stubGlobal('cancelAnimationFrame', () => frames.pop());
	});
	afterEach(() => vi.unstubAllGlobals());

	it('collapses any number of calls inside one frame into one run with the latest value', () => {
		const spy = vi.fn();
		const onFrame = rafThrottle(spy);
		for (let i = 0; i < 500; i += 1) onFrame(i);
		expect(frames).toHaveLength(1);
		expect(spy).not.toHaveBeenCalled();
		frames[0](0);
		expect(spy).toHaveBeenCalledOnce();
		expect(spy).toHaveBeenCalledWith(499);
	});

	it('schedules a new frame for calls that arrive after the previous one ran', () => {
		const spy = vi.fn();
		const onFrame = rafThrottle(spy);
		onFrame(1);
		frames.shift()!(0);
		onFrame(2);
		expect(frames).toHaveLength(1);
		frames.shift()!(0);
		expect(spy.mock.calls).toEqual([[1], [2]]);
	});

	it('cancel and flush', () => {
		const spy = vi.fn();
		const onFrame = rafThrottle(spy);
		onFrame(1);
		onFrame.cancel();
		expect(spy).not.toHaveBeenCalled();
		onFrame(2);
		onFrame.flush();
		expect(spy).toHaveBeenCalledWith(2);
	});
});

describe('debounce', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('runs once, after the calls stop', () => {
		const spy = vi.fn();
		const later = debounce(spy, 100);
		later(1);
		vi.advanceTimersByTime(60);
		later(2);
		vi.advanceTimersByTime(60);
		expect(spy).not.toHaveBeenCalled();
		vi.advanceTimersByTime(40);
		expect(spy).toHaveBeenCalledOnce();
		expect(spy).toHaveBeenCalledWith(2);
	});
});
