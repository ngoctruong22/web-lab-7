import { TestBed } from '@angular/core/testing';
import { StorageManager } from '../../core/storage/storage-manager';
import {
	CHAT_DEFAULT_WIDTH,
	CHAT_MAX_WIDTH,
	CHAT_MIN_WIDTH,
	CHAT_WIDTH_VAR,
	ChatLayoutService,
	clampChatWidth,
} from './chat-layout.service';

describe('clampChatWidth', () => {
	it('stays between the minimum and the maximum', () => {
		expect(clampChatWidth(100, 1600)).toBe(CHAT_MIN_WIDTH);
		expect(clampChatWidth(5000, 3000)).toBe(CHAT_MAX_WIDTH);
		expect(clampChatWidth(500, 1600)).toBe(500);
	});

	it('always leaves room for the page next to the chat', () => {
		expect(clampChatWidth(800, 1000)).toBe(640); // 1000 - 360
		expect(clampChatWidth(800, 500)).toBe(CHAT_MIN_WIDTH);
	});

	it('survives garbage', () => {
		expect(clampChatWidth(Number.NaN, 1600)).toBe(CHAT_DEFAULT_WIDTH);
		expect(clampChatWidth(Number.POSITIVE_INFINITY, 1600)).toBe(CHAT_DEFAULT_WIDTH);
	});
});

describe('ChatLayoutService', () => {
	let service: ChatLayoutService;
	let stored: { open: boolean; width: number } | null;
	const saveChatLayout = vi.fn((layout: { open: boolean; width: number }) => (stored = layout));

	beforeEach(() => {
		vi.useFakeTimers();
		stored = null;
		saveChatLayout.mockClear();
		document.documentElement.style.removeProperty(CHAT_WIDTH_VAR);
		Object.defineProperty(window, 'innerWidth', {
			value: 1400,
			configurable: true,
			writable: true,
		});
		TestBed.configureTestingModule({
			providers: [
				{
					provide: StorageManager,
					useValue: { saveChatLayout, getChatLayout: () => stored },
				},
			],
		});
		service = TestBed.inject(ChatLayoutService);
	});
	afterEach(() => {
		service.destroy();
		vi.useRealTimers();
	});

	it('starts closed and toggles', () => {
		service.init();
		expect(service.open()).toBe(false);
		service.toggle();
		expect(service.open()).toBe(true);
		service.close();
		expect(service.open()).toBe(false);
	});

	it('restores the saved state', () => {
		stored = { open: true, width: 555 };
		service.init();
		expect(service.open()).toBe(true);
		expect(service.width()).toBe(555);
	});

	it('mirrors the width into a CSS variable on <html>', () => {
		service.init();
		TestBed.tick();
		expect(document.documentElement.style.getPropertyValue(CHAT_WIDTH_VAR)).toBe(
			`${CHAT_DEFAULT_WIDTH}px`,
		);
		service.commitWidth(600);
		TestBed.tick();
		expect(document.documentElement.style.getPropertyValue(CHAT_WIDTH_VAR)).toBe('600px');
	});

	it('a drag writes the DOM directly and only the end of the drag changes state and storage', () => {
		service.init();
		TestBed.tick();
		vi.advanceTimersByTime(1000);
		saveChatLayout.mockClear();

		service.beginResize();
		expect(service.resizing()).toBe(true);
		for (let width = 430; width <= 700; width += 10) service.setLiveWidth(width);
		expect(document.documentElement.style.getPropertyValue(CHAT_WIDTH_VAR)).toBe('700px');
		expect(service.width()).toBe(CHAT_DEFAULT_WIDTH); // signal untouched during the drag
		TestBed.tick();
		vi.advanceTimersByTime(1000);
		expect(saveChatLayout).not.toHaveBeenCalled();

		service.endResize(700);
		TestBed.tick();
		vi.advanceTimersByTime(1000);
		expect(service.resizing()).toBe(false);
		expect(service.width()).toBe(700);
		expect(saveChatLayout).toHaveBeenCalledTimes(1);
		expect(saveChatLayout).toHaveBeenCalledWith({ open: false, width: 700 });
	});

	it('clamps a live width to the current window', () => {
		service.init();
		expect(service.setLiveWidth(5000)).toBe(CHAT_MAX_WIDTH);
		expect(service.setLiveWidth(10)).toBe(CHAT_MIN_WIDTH);
	});

	it('follows the window: a narrow window shrinks the chat and switches to the mobile layout', () => {
		service.init();
		service.commitWidth(800);
		(window as { innerWidth: number }).innerWidth = 700;
		window.dispatchEvent(new Event('resize'));
		vi.advanceTimersByTime(200);
		expect(service.viewport()).toBe(700);
		expect(service.isMobile()).toBe(true);
		expect(service.effectiveWidth()).toBeLessThanOrEqual(
			700 - 360 > CHAT_MIN_WIDTH ? 700 - 360 : CHAT_MIN_WIDTH,
		);
	});

	it('maximise fills the window, reset returns to the default', () => {
		service.init();
		service.toggleMaximize();
		expect(service.effectiveWidth()).toBe(service.viewport());
		service.resetWidth();
		expect(service.maximized()).toBe(false);
		expect(service.width()).toBe(CHAT_DEFAULT_WIDTH);
	});

	it('many window resize events cause only a few updates', () => {
		service.init();
		const spy = vi.fn();
		const stop = TestBed.runInInjectionContext(() => {
			const original = service.viewport.set.bind(service.viewport);
			service.viewport.set = (value: number) => {
				spy(value);
				original(value);
			};
			return () => undefined;
		});
		for (let i = 0; i < 100; i += 1) {
			(window as { innerWidth: number }).innerWidth = 1000 + i;
			window.dispatchEvent(new Event('resize'));
			vi.advanceTimersByTime(5);
		}
		vi.advanceTimersByTime(500);
		stop();
		expect(spy.mock.calls.length).toBeLessThan(10);
		expect(service.viewport()).toBe(1099);
	});
});
