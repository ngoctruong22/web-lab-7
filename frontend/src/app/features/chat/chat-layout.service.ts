import { isPlatformBrowser } from '@angular/common';
import { computed, effect, inject, Injectable, PLATFORM_ID, signal } from '@angular/core';
import { StorageManager } from '../../core/storage/storage-manager';
import { throttle } from '../../core/util/throttle';

export const CHAT_MIN_WIDTH = 320;
export const CHAT_DEFAULT_WIDTH = 420;
export const CHAT_MAX_WIDTH = 900;
/** The page beside the chat never gets narrower than this. */
export const CHAT_MIN_CONTENT_WIDTH = 360;
/** Below this the chat is a full-screen overlay instead of a docked column. */
export const MOBILE_BREAKPOINT = 768;
export const CHAT_WIDTH_VAR = '--chat-width';

/** Keeps the chat width inside [min, max] where max leaves room for the page next to it. */
export function clampChatWidth(width: number, viewport: number): number {
	const room = Math.max(CHAT_MIN_WIDTH, viewport - CHAT_MIN_CONTENT_WIDTH);
	const upper = Math.min(CHAT_MAX_WIDTH, room);
	if (!Number.isFinite(width)) return Math.min(CHAT_DEFAULT_WIDTH, upper);
	return Math.round(Math.min(upper, Math.max(CHAT_MIN_WIDTH, width)));
}

/**
 * Layout state of the right-hand chat sidebar (the "secondary side bar" of the workbench, like the Chat
 * panel of VS Code): open/closed, width, maximised. The width is a CSS variable on <html>, so the
 * sidebar and the page next to it follow one value.
 *
 * Resizing is the expensive part: each width change re-lays-out the page. The drag therefore writes
 * the CSS variable through rafThrottle (at most once per frame) and commits to the signal - and to
 * storage - only through throttle / when the drag ends. Window resizes are throttled too.
 */
@Injectable({ providedIn: 'root' })
export class ChatLayoutService {
	private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
	private readonly storage = inject(StorageManager);

	readonly open = signal(false);
	readonly width = signal(CHAT_DEFAULT_WIDTH);
	readonly maximized = signal(false);
	/** True while the handle is being dragged: the page disables hover work and text selection. */
	readonly resizing = signal(false);
	readonly viewport = signal(1280);

	readonly isMobile = computed(() => this.viewport() < MOBILE_BREAKPOINT);
	/** What the sidebar is actually drawn with (clamped to the current window). */
	readonly effectiveWidth = computed(() =>
		this.maximized() ? this.viewport() : clampChatWidth(this.width(), this.viewport()),
	);

	private readonly saveThrottled = throttle(() => {
		this.storage.saveChatLayout({ open: this.open(), width: this.width() });
	}, 300);

	private readonly onWindowResize = throttle(() => {
		this.viewport.set(window.innerWidth);
	}, 120);

	private restored = false;

	constructor() {
		// the CSS variable always follows the signal; during a drag it is written directly (see setLiveWidth)
		effect(() => {
			const width = this.effectiveWidth();
			if (this.isBrowser) this.applyToDom(width);
		});
		effect(() => {
			// read the signals so the effect re-runs, but write nothing before the saved state was restored
			const snapshot = { open: this.open(), width: this.width() };
			if (this.isBrowser && this.restored && snapshot.width > 0) this.saveThrottled();
		});
	}

	/** Browser only, after the first render: restores the saved state and starts listening to the window. */
	init(): void {
		if (!this.isBrowser || this.restored) return;
		this.viewport.set(window.innerWidth);
		const saved = this.storage.getChatLayout();
		if (saved) {
			this.width.set(clampChatWidth(saved.width, window.innerWidth));
			this.open.set(saved.open);
		}
		this.restored = true;
		window.addEventListener('resize', this.onWindowResize, { passive: true });
	}

	toggle(): void {
		this.open.update((value) => !value);
	}

	openPanel(): void {
		this.open.set(true);
	}

	close(): void {
		this.open.set(false);
		this.maximized.set(false);
	}

	toggleMaximize(): void {
		this.maximized.update((value) => !value);
	}

	resetWidth(): void {
		this.width.set(CHAT_DEFAULT_WIDTH);
		this.maximized.set(false);
	}

	/** Commits a width (end of a drag, keyboard step). */
	commitWidth(width: number): void {
		this.width.set(clampChatWidth(width, this.viewport()));
	}

	/** Writes the width to the DOM only, without touching signals: used on every frame of a drag. */
	setLiveWidth(width: number): number {
		const clamped = clampChatWidth(width, this.viewport());
		if (this.isBrowser) this.applyToDom(clamped);
		return clamped;
	}

	beginResize(): void {
		this.resizing.set(true);
	}

	endResize(finalWidth: number): void {
		this.resizing.set(false);
		this.commitWidth(finalWidth);
	}

	private applyToDom(width: number): void {
		document.documentElement.style.setProperty(CHAT_WIDTH_VAR, `${width}px`);
	}

	destroy(): void {
		if (this.isBrowser) window.removeEventListener('resize', this.onWindowResize);
		this.onWindowResize.cancel();
		this.saveThrottled.flush();
	}
}
