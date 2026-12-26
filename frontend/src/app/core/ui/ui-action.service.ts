import { inject, Injectable } from '@angular/core';
import { Router } from '@angular/router';
import { ChatLayoutService, CHAT_MAX_WIDTH, CHAT_MIN_WIDTH } from '../../features/chat/chat-layout.service';
import { AppearanceService, FONT_SCALE_MAX, FONT_SCALE_MIN, isSafeColor } from './appearance.service';

/** What the assistant may do in the browser. Each entry is a call into the same service a button would use. */
export const NAVIGATION_PATHS = ['/', '/students', '/rag', '/playground', '/profile'] as const;

export interface UiActionResult {
	ok: boolean;
	message?: string;
}

export interface UiState {
	mode: 'light' | 'dark' | 'system';
	fontScale: number;
	background: string | null;
	header: string | null;
	accent: string | null;
	chatOpen: boolean;
	chatWidth: number;
	path: string;
}

/**
 * Executes `ui` events of the assistant. The server already validated the request, and this validates it
 * AGAIN: the allow-list below is the only thing the model can reach in the browser, and every value is checked
 * here on the way in. Unknown actions are refused and reported, never guessed at.
 */
@Injectable({ providedIn: 'root' })
export class UiActionService {
	private readonly appearance = inject(AppearanceService);
	private readonly layout = inject(ChatLayoutService);
	private readonly router = inject(Router);

	run(action: string, args: Record<string, unknown>): UiActionResult {
		switch (action) {
			case 'appearance.theme': {
				const mode = args['mode'];
				if (mode !== 'light' && mode !== 'dark' && mode !== 'system') return fail('mode must be light, dark or system');
				this.appearance.setMode(mode);
				return { ok: true };
			}
			case 'appearance.font': {
				const percent = Number(args['percent']);
				if (!Number.isFinite(percent) || percent < FONT_SCALE_MIN || percent > FONT_SCALE_MAX) return fail(`size must be ${FONT_SCALE_MIN}-${FONT_SCALE_MAX}%`);
				this.appearance.setFontScale(percent);
				return { ok: true };
			}
			case 'appearance.background':
			case 'appearance.header':
			case 'appearance.accent': {
				const color = args['color'];
				if (color !== null && !isSafeColor(color)) return fail('not a valid color');
				if (action === 'appearance.background') this.appearance.setBackground(color);
				else if (action === 'appearance.header') this.appearance.setHeader(color);
				else this.appearance.setAccent(color);
				return { ok: true };
			}
			case 'appearance.reset':
				this.appearance.reset();
				return { ok: true };
			case 'layout.chat': {
				switch (args['action']) {
					case 'open': this.layout.openPanel(); break;
					case 'close': this.layout.close(); break;
					case 'toggle': this.layout.toggle(); break;
					case 'maximize': this.layout.openPanel(); this.layout.maximized.set(true); break;
					case 'restore': this.layout.maximized.set(false); break;
					case 'width': {
						const px = Number(args['px']);
						if (!Number.isFinite(px) || px < CHAT_MIN_WIDTH || px > CHAT_MAX_WIDTH) return fail(`width must be ${CHAT_MIN_WIDTH}-${CHAT_MAX_WIDTH}px`);
						this.layout.openPanel();
						this.layout.maximized.set(false);
						this.layout.commitWidth(px);
						break;
					}
					default: return fail('unknown chat action');
				}
				return { ok: true };
			}
			case 'layout.navigate': {
				const path = args['path'];
				if (typeof path !== 'string' || !(NAVIGATION_PATHS as readonly string[]).includes(path)) return fail('page is not allowed');
				void this.router.navigateByUrl(path);
				return { ok: true };
			}
			default:
				return fail(`unknown action ${action.slice(0, 40)}`);
		}
	}

	/** Sent with every chat message: how the screen looks now. */
	snapshot(): UiState {
		return {
			...this.appearance.snapshot(),
			chatOpen: this.layout.open(),
			chatWidth: this.layout.effectiveWidth(),
			path: this.router.url.split(/[?#]/)[0] || '/',
		};
	}
}

function fail(message: string): UiActionResult {
	return { ok: false, message };
}
