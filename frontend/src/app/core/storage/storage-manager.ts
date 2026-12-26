import { isPlatformBrowser } from '@angular/common';
import { inject, Injectable, PLATFORM_ID } from '@angular/core';
import { injectRequest } from '@analogjs/router/tokens';
import type { AuthResponse } from '../auth/auth.model';
import { AUTH_COOKIE, parseSession } from '../auth/session';
import {
	CookieStorageDriver,
	LocalStorageDriver,
	NullStorageDriver,
	RequestCookieDriver,
	StorageDriver,
} from './storage-drivers';

/** Centralised definition of all storage keys. */
export const STORAGE_KEYS = {
	/** The package containing the accessToken, refreshToken, user... */
	AUTH_DATA: AUTH_COOKIE,
	APP_THEME: 'user_theme_preference',
	CHAT_LAYOUT: 'chat_sidebar_layout',
	APPEARANCE: 'app_appearance',
} as const;

/**
 * Two separate channels:
 *  - secure: cookie-based, holds the auth session. The cookie is what lets the SERVER render the
 *    same signed-in page as the browser.
 *  - public: LocalStorage-based, holds general preferences (browser only)
 */
@Injectable({ providedIn: 'root' })
export class StorageManager {
	private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
	private readonly request = injectRequest();

	private readonly secureStorage: StorageDriver = this.isBrowser
		? new CookieStorageDriver()
		: new RequestCookieDriver(() => this.request?.headers.cookie);
	private readonly publicStorage: StorageDriver = this.isBrowser
		? new LocalStorageDriver()
		: new NullStorageDriver();

	// ---- secure layer (cookie-only) ----
	saveAuthSession(session: AuthResponse | null | undefined): void {
		if (!session) return;
		this.secureStorage.set(STORAGE_KEYS.AUTH_DATA, JSON.stringify(session));
	}

	getAuthSession(): AuthResponse | null {
		const rawJson = this.secureStorage.get(STORAGE_KEYS.AUTH_DATA);
		if (!rawJson) return null;
		const session = parseSession(rawJson);
		if (!session) this.clearAuth();
		return session;
	}

	getAccessToken(): string | null {
		return this.getAuthSession()?.accessToken || null;
	}

	clearAuth(): void {
		this.secureStorage.remove(STORAGE_KEYS.AUTH_DATA);
	}

	// ---- general layer (LocalStorage-only) ----
	saveTheme(themeName: string): void {
		this.publicStorage.set(STORAGE_KEYS.APP_THEME, themeName);
	}

	getTheme(): string {
		return this.publicStorage.get(STORAGE_KEYS.APP_THEME) || 'light';
	}

	/** Chat sidebar: open/closed and width, JSON. Browser only (the server renders it closed). */
	saveChatLayout(layout: { open: boolean; width: number }): void {
		this.publicStorage.set(STORAGE_KEYS.CHAT_LAYOUT, JSON.stringify(layout));
	}

	/** Light/dark mode, interface size and chosen colors, JSON. The same key is read by the inline script of index.html before the first paint. */
	saveAppearance(state: { mode: string; fontScale: number; background: string | null; header: string | null; accent: string | null }): void {
		this.publicStorage.set(STORAGE_KEYS.APPEARANCE, JSON.stringify(state));
	}

	getAppearance(): {
		mode: 'light' | 'dark' | 'system';
		fontScale: number;
		background: string | null;
		header: string | null;
		accent: string | null;
	} | null {
		const raw = this.publicStorage.get(STORAGE_KEYS.APPEARANCE);
		if (!raw) return null;
		try {
			const value = JSON.parse(raw) as Record<string, unknown>;
			const color = (item: unknown): string | null =>
				typeof item === 'string' && /^(?:#[0-9a-f]{3,8}|[a-z]{3,20}|(?:rgb|hsl)a?\(\s*[-\d.%\s,/]+\))$/i.test(item) ? item : null;
			const mode = value['mode'];
			if (mode !== 'light' && mode !== 'dark' && mode !== 'system') return null;
			const scale = Number(value['fontScale']);
			return {
				mode,
				fontScale: Number.isFinite(scale) ? Math.min(160, Math.max(70, Math.round(scale))) : 100,
				background: color(value['background']),
				header: color(value['header']),
				accent: color(value['accent']),
			};
		} catch {
			return null;
		}
	}

	getChatLayout(): { open: boolean; width: number } | null {
		const raw = this.publicStorage.get(STORAGE_KEYS.CHAT_LAYOUT);
		if (!raw) return null;
		try {
			const value = JSON.parse(raw) as { open?: unknown; width?: unknown };
			if (typeof value.open !== 'boolean' || typeof value.width !== 'number') return null;
			return { open: value.open, width: value.width };
		} catch {
			return null;
		}
	}
}
