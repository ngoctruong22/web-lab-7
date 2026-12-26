import { TestBed } from '@angular/core/testing';
import { StorageManager } from '../storage/storage-manager';
import { AppearanceService, DEFAULT_APPEARANCE, FONT_SCALE_MAX, FONT_SCALE_MIN, isSafeColor } from './appearance.service';

describe('AppearanceService', () => {
	let service: AppearanceService;
	let stored: ReturnType<StorageManager['getAppearance']>;
	const saveAppearance = vi.fn((state: NonNullable<typeof stored>) => (stored = state));
	let systemDark = false;
	let listener: ((event: { matches: boolean }) => void) | null = null;
	const root = document.documentElement;
	const variable = (name: string): string => root.style.getPropertyValue(name);

	beforeEach(() => {
		stored = null;
		systemDark = false;
		listener = null;
		saveAppearance.mockClear();
		root.removeAttribute('data-appearance');
		root.removeAttribute('style');
		vi.stubGlobal('matchMedia', () => ({
			get matches() {
				return systemDark;
			},
			addEventListener: (_type: string, handler: (event: { matches: boolean }) => void) => (listener = handler),
		}));
		TestBed.configureTestingModule({ providers: [{ provide: StorageManager, useValue: { saveAppearance, getAppearance: () => stored } }] });
		service = TestBed.inject(AppearanceService);
	});
	afterEach(() => vi.unstubAllGlobals());

	const settle = (): void => TestBed.tick();

	it('starts light with the default sizes and colors, and restores what was saved', () => {
		service.init();
		settle();
		expect(service.state()).toEqual(DEFAULT_APPEARANCE);
		expect(root.getAttribute('data-appearance')).toBe('light');
	});

	it('restores a saved dark setup', () => {
		stored = { mode: 'dark', fontScale: 120, background: '#101820', header: null, accent: 'teal' };
		service.init();
		settle();
		expect(root.getAttribute('data-appearance')).toBe('dark');
		expect(variable('--app-zoom')).toBe('1.2');
		expect(variable('--color-background')).toBe('#101820');
		expect(variable('--color-primary')).toBe('teal');
	});

	it('dark / light / toggle change the attribute and are saved', () => {
		service.init();
		service.setMode('dark');
		settle();
		expect(root.getAttribute('data-appearance')).toBe('dark');
		expect(root.style.colorScheme).toBe('dark');
		expect(stored?.mode).toBe('dark');
		service.toggleMode();
		settle();
		expect(root.getAttribute('data-appearance')).toBe('light');
		service.toggleMode();
		settle();
		expect(service.resolvedMode()).toBe('dark');
	});

	it('"system" follows the operating system, also when it changes', () => {
		systemDark = true;
		service.init();
		service.setMode('system');
		settle();
		expect(root.getAttribute('data-appearance')).toBe('dark');
		listener?.({ matches: false });
		settle();
		expect(root.getAttribute('data-appearance')).toBe('light');
		expect(stored?.mode).toBe('system');
	});

	it('interface size is limited to 70..160 and applied as a zoom factor', () => {
		service.init();
		service.setFontScale(500);
		settle();
		expect(service.state().fontScale).toBe(FONT_SCALE_MAX);
		expect(variable('--app-zoom')).toBe('1.6');
		service.setFontScale(10);
		expect(service.state().fontScale).toBe(FONT_SCALE_MIN);
		service.setFontScale(100);
		settle();
		expect(variable('--app-zoom')).toBe(''); // normal size leaves no override behind
	});

	it('a dark page color brings light text; a light one brings dark text; the header follows unless it has its own color', () => {
		service.init();
		service.setBackground('#101820');
		settle();
		expect(variable('--color-background')).toBe('#101820');
		expect(variable('--color-typography')).toBe('#e6edf3');
		expect(variable('--color-header')).toContain('color-mix(in srgb, #101820 88%, #ffffff)');
		expect(variable('--theme-text-color')).toBe('#f0f6fc');

		service.setBackground('#fff8e1');
		settle();
		expect(variable('--color-typography')).toBe('#1f323b');

		service.setHeader('#003366');
		settle();
		expect(variable('--color-header')).toBe('#003366');
		expect(variable('--theme-frame-wrapper-padding-color')).toBe('#003366');
		expect(variable('--theme-text-color')).toBe('#f0f6fc'); // light text on the dark header
	});

	it('the accent drives the primary color and its tint', () => {
		service.init();
		service.setAccent('orange');
		settle();
		expect(variable('--color-primary')).toBe('orange');
		expect(variable('--color-blue-light')).toContain('color-mix(in srgb, orange 16%');
	});

	it('only safe colors are accepted; anything else clears the setting', () => {
		service.init();
		service.setHeader('teal');
		for (const bad of ['url(http://evil)', 'red; background: url(x)', 'var(--x)', 'expression(alert(1))', '']) {
			service.setHeader(bad);
			expect(service.state().header, bad).toBeNull();
			service.setHeader('teal');
		}
		expect(isSafeColor('#abc')).toBe(true);
		expect(isSafeColor('rgb(1, 2, 3)')).toBe(true);
		expect(isSafeColor('hsl(10 50% 50%)')).toBe(true);
		expect(isSafeColor(42)).toBe(false);
	});

	it('reset returns everything to the defaults and removes every inline override', () => {
		service.init();
		service.setMode('dark');
		service.setFontScale(130);
		service.setBackground('navy');
		service.setHeader('teal');
		service.setAccent('orange');
		settle();
		service.reset();
		settle();
		expect(service.state()).toEqual(DEFAULT_APPEARANCE);
		for (const name of ['--color-background', '--color-header', '--color-primary', '--app-zoom', '--color-typography', '--theme-text-color']) expect(variable(name), name).toBe('');
		expect(root.getAttribute('data-appearance')).toBe('light');
	});
});
