import { isPlatformBrowser } from '@angular/common';
import { computed, effect, inject, Injectable, PLATFORM_ID, signal } from '@angular/core';
import { StorageManager } from '../storage/storage-manager';
import { prefersLightText } from './color';

export type ColorMode = 'light' | 'dark' | 'system';

export interface AppearanceState {
	mode: ColorMode;
	/** interface size in percent, 70..160 */
	fontScale: number;
	/** null = the theme's own color */
	background: string | null;
	header: string | null;
	accent: string | null;
}

export const FONT_SCALE_MIN = 70;
export const FONT_SCALE_MAX = 160;
export const DEFAULT_APPEARANCE: AppearanceState = {
	mode: 'light',
	fontScale: 100,
	background: null,
	header: null,
	accent: null,
};

/** The CSS variables this service owns. Removing them returns control to the stylesheet. */
const OWNED_VARIABLES = [
	'--color-background',
	'--color-header',
	'--color-typography',
	'--color-stroke-sub',
	'--color-border-main',
	'--color-primary',
	'--color-blue-light',
	'--theme-text-color',
	'--theme-frame-wrapper-padding-color',
	'--app-zoom',
] as const;

const SAFE_COLOR = /^(?:#[0-9a-f]{3,8}|[a-z]{3,20}|(?:rgb|hsl)a?\(\s*[-\d.%\s,/]+\))$/i;

export function isSafeColor(value: unknown): value is string {
	return typeof value === 'string' && SAFE_COLOR.test(value.trim());
}

/**
 * How the application looks: light / dark / system, interface size, page, header and accent colors.
 *
 * This is THE place that changes it. The header's sun/moon button calls it, and so does the assistant: a
 * chat request like "chuyển app sang nền tối" ends in `ui` events that UiActionService turns into the very same
 * calls. One implementation, two ways to reach it. Dark mode itself is CSS (`html[data-appearance=dark]` in
 * _tokens.scss); colors the person chose are inline CSS variables on <html>, which beat the stylesheet.
 */
@Injectable({ providedIn: 'root' })
export class AppearanceService {
	private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
	private readonly storage = inject(StorageManager);

	readonly state = signal<AppearanceState>({ ...DEFAULT_APPEARANCE });
	private readonly systemDark = signal(false);

	/** What is actually shown: `system` resolves to the OS setting. */
	readonly resolvedMode = computed<'light' | 'dark'>(() => {
		const mode = this.state().mode;
		return mode === 'system' ? (this.systemDark() ? 'dark' : 'light') : mode;
	});

	private restored = false;

	constructor() {
		effect(() => {
			const state = this.state();
			const resolved = this.resolvedMode();
			if (!this.isBrowser || !this.restored) return;
			this.apply(state, resolved);
			this.storage.saveAppearance(state);
		});
	}

	/** Browser only, after the first render. */
	init(): void {
		if (!this.isBrowser || this.restored) return;
		const media = window.matchMedia?.('(prefers-color-scheme: dark)');
		if (media) {
			this.systemDark.set(media.matches);
			media.addEventListener?.('change', (event) => this.systemDark.set(event.matches));
		}
		const saved = this.storage.getAppearance();
		if (saved) this.state.set(saved);
		this.restored = true;
	}

	// ---- the API (used by buttons and by the assistant) ------------------------------------------------
	setMode(mode: ColorMode): void {
		this.state.update((state) => ({ ...state, mode }));
	}

	toggleMode(): void {
		this.setMode(this.resolvedMode() === 'dark' ? 'light' : 'dark');
	}

	setFontScale(percent: number): void {
		const clamped = Math.round(Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, percent)));
		this.state.update((state) => ({ ...state, fontScale: clamped }));
	}

	setBackground(color: string | null): void {
		this.state.update((state) => ({ ...state, background: this.accepted(color) }));
	}

	setHeader(color: string | null): void {
		this.state.update((state) => ({ ...state, header: this.accepted(color) }));
	}

	setAccent(color: string | null): void {
		this.state.update((state) => ({ ...state, accent: this.accepted(color) }));
	}

	reset(): void {
		this.state.set({ ...DEFAULT_APPEARANCE });
	}

	/** Reported to the assistant with each message, so it can answer "what is it now" and make relative changes. */
	snapshot(): AppearanceState {
		return { ...this.state(), mode: this.state().mode };
	}

	private accepted(color: string | null): string | null {
		return color !== null && isSafeColor(color) ? color.trim() : null;
	}

	private apply(state: AppearanceState, resolved: 'light' | 'dark'): void {
		const root = document.documentElement;
		root.setAttribute('data-appearance', resolved);
		root.style.colorScheme = resolved;
		for (const name of OWNED_VARIABLES) root.style.removeProperty(name);
		const set = (name: (typeof OWNED_VARIABLES)[number], value: string): void => root.style.setProperty(name, value);

		if (state.fontScale !== 100) set('--app-zoom', String(state.fontScale / 100));

		const { background } = state;
		if (background) {
			const light = prefersLightText(background);
			set('--color-background', background);
			set('--color-typography', light ? '#e6edf3' : '#1f323b');
			set('--color-stroke-sub', light ? '#9aa7b3' : '#59636e');
			set('--color-border-main', light ? 'rgba(255, 255, 255, 0.18)' : 'rgba(0, 0, 0, 0.15)');
			// without its own color the header follows the page color, a little lighter or darker
			if (!state.header) {
				const header = `color-mix(in srgb, ${background} 88%, ${light ? '#ffffff' : '#000000'})`;
				set('--color-header', header);
				set('--theme-frame-wrapper-padding-color', header);
				set('--theme-text-color', light ? '#f0f6fc' : '#1f2328');
			}
		}
		if (state.header) {
			set('--color-header', state.header);
			set('--theme-frame-wrapper-padding-color', state.header);
			set('--theme-text-color', prefersLightText(state.header) ? '#f0f6fc' : '#1f2328');
		}
		if (state.accent) {
			set('--color-primary', state.accent);
			set('--color-blue-light', `color-mix(in srgb, ${state.accent} 16%, ${background ?? 'var(--color-background)'})`);
		}
	}
}
