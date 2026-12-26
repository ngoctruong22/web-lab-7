import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { ChatLayoutService } from '../../features/chat/chat-layout.service';
import { StorageManager } from '../storage/storage-manager';
import { AppearanceService } from './appearance.service';
import { UiActionService } from './ui-action.service';

describe('UiActionService: what the assistant may do in the browser', () => {
	let actions: UiActionService;
	let appearance: AppearanceService;
	let layout: ChatLayoutService;
	const navigateByUrl = vi.fn(() => Promise.resolve(true));
	const router = { navigateByUrl, url: '/rag?x=1#top' };

	beforeEach(() => {
		navigateByUrl.mockClear();
		vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined }));
		TestBed.configureTestingModule({
			providers: [
				{ provide: StorageManager, useValue: { saveAppearance: () => undefined, getAppearance: () => null, saveChatLayout: () => undefined, getChatLayout: () => null } },
				{ provide: Router, useValue: router },
			],
		});
		actions = TestBed.inject(UiActionService);
		appearance = TestBed.inject(AppearanceService);
		layout = TestBed.inject(ChatLayoutService);
		appearance.init();
		layout.init();
	});
	afterEach(() => {
		layout.destroy();
		vi.unstubAllGlobals();
	});

	it('appearance actions call the same service the buttons use', () => {
		expect(actions.run('appearance.theme', { mode: 'dark' })).toEqual({ ok: true });
		expect(appearance.state().mode).toBe('dark');
		actions.run('appearance.font', { percent: 120 });
		expect(appearance.state().fontScale).toBe(120);
		actions.run('appearance.background', { color: '#101820' });
		actions.run('appearance.header', { color: 'teal' });
		actions.run('appearance.accent', { color: 'orange' });
		expect(appearance.state()).toMatchObject({ background: '#101820', header: 'teal', accent: 'orange' });
		actions.run('appearance.header', { color: null });
		expect(appearance.state().header).toBeNull();
		actions.run('appearance.reset', {});
		expect(appearance.state().mode).toBe('light');
		expect(appearance.state().background).toBeNull();
	});

	it('refuses wrong values instead of applying them', () => {
		expect(actions.run('appearance.theme', { mode: 'purple' })).toMatchObject({ ok: false });
		expect(actions.run('appearance.font', { percent: 5000 })).toMatchObject({ ok: false });
		expect(actions.run('appearance.font', { percent: 'big' })).toMatchObject({ ok: false });
		expect(actions.run('appearance.header', { color: 'url(javascript:alert(1))' })).toMatchObject({ ok: false, message: 'not a valid color' });
		expect(actions.run('appearance.background', {})).toMatchObject({ ok: false });
		expect(appearance.state().mode).toBe('light');
		expect(appearance.state().header).toBeNull();
		expect(appearance.state().fontScale).toBe(100);
	});

	it('chat panel: open, close, maximize, restore, width inside its limits', () => {
		actions.run('layout.chat', { action: 'open' });
		expect(layout.open()).toBe(true);
		actions.run('layout.chat', { action: 'maximize' });
		expect(layout.maximized()).toBe(true);
		actions.run('layout.chat', { action: 'restore' });
		expect(layout.maximized()).toBe(false);
		actions.run('layout.chat', { action: 'width', px: 600 });
		expect(layout.width()).toBe(600);
		actions.run('layout.chat', { action: 'close' });
		expect(layout.open()).toBe(false);
		actions.run('layout.chat', { action: 'toggle' });
		expect(layout.open()).toBe(true);
		expect(actions.run('layout.chat', { action: 'width', px: 50 })).toMatchObject({ ok: false });
		expect(actions.run('layout.chat', { action: 'width', px: 'wide' })).toMatchObject({ ok: false });
		expect(actions.run('layout.chat', { action: 'explode' })).toMatchObject({ ok: false });
	});

	it('navigation is limited to the known pages', () => {
		expect(actions.run('layout.navigate', { path: '/playground' })).toEqual({ ok: true });
		expect(navigateByUrl).toHaveBeenCalledWith('/playground');
		for (const path of ['/admin', 'https://evil.example', '//evil.example', '/rag/../../x', '', 42]) {
			expect(actions.run('layout.navigate', { path }), String(path)).toMatchObject({ ok: false });
		}
		expect(navigateByUrl).toHaveBeenCalledTimes(1);
	});

	it('unknown actions are refused and named', () => {
		expect(actions.run('system.shutdown', {})).toEqual({ ok: false, message: 'unknown action system.shutdown' });
		expect(actions.run('__proto__.x', {})).toMatchObject({ ok: false });
	});

	it('the snapshot sent with a chat message says how the screen looks', () => {
		appearance.setMode('dark');
		appearance.setFontScale(110);
		layout.openPanel();
		layout.commitWidth(520);
		expect(actions.snapshot()).toEqual({
			mode: 'dark',
			fontScale: 110,
			background: null,
			header: null,
			accent: null,
			chatOpen: true,
			chatWidth: 520,
			path: '/rag',
		});
	});
});
