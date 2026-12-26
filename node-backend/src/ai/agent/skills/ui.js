import { CliError } from '../cli-parser.js';
import { parseColor } from './common.js';

/**
 * UI skills. They do not touch the browser themselves: they validate the request and emit a `ui` effect,
 * which the frontend runs through the SAME functions the buttons and menus use (AppearanceService,
 * ChatLayoutService, the router). `ctx.uiState` is what the browser reported with the message.
 */
const FONT_WORDS = { small: 90, smaller: 85, normal: 100, default: 100, large: 115, bigger: 115, huge: 135 };
export const NAVIGATION_PATHS = Object.freeze(['/', '/students', '/rag', '/playground', '/profile']);

const ui = (action, args = {}) => ({ type: 'ui', action, args });

export function createAppearanceSkill() {
	const colorCommand = (name, label, action) => ({
		name,
		usage: `appearance ${name} <color|reset>`,
		min: 1,
		run({ positional }) {
			const value = positional[0].toLowerCase() === 'reset' ? null : parseColor(positional[0], this.usage);
			return {
				text: value === null ? `The ${label} color is back to the default.` : `The ${label} color is now ${value}.`,
				effects: [ui(action, { color: value })],
			};
		},
	});

	return {
		name: 'appearance',
		commands: [
			{
				name: 'theme',
				usage: 'appearance theme <light|dark|system|toggle>',
				min: 1,
				run({ positional }, ctx) {
					const word = positional[0].toLowerCase();
					if (!['light', 'dark', 'system', 'toggle'].includes(word)) throw new CliError('Mode must be light, dark, system or toggle', { usage: this.usage });
					const current = ctx.uiState?.mode;
					const mode = word === 'toggle' ? (current === 'dark' ? 'light' : 'dark') : word;
					return { text: `Theme is now ${mode}.`, effects: [ui('appearance.theme', { mode })] };
				},
			},
			{
				name: 'font',
				usage: 'appearance font <70..160 | small|normal|large | +N | -N>',
				min: 1,
				run({ positional }, ctx) {
					const word = positional[0].toLowerCase();
					const base = Number.isFinite(ctx.uiState?.fontScale) ? ctx.uiState.fontScale : 100;
					let percent;
					if (Object.hasOwn(FONT_WORDS, word)) percent = FONT_WORDS[word];
					else if (/^[+-]\d+$/.test(word)) percent = base + Number(word);
					else if (/^\d+%?$/.test(word)) percent = Number.parseInt(word, 10);
					else throw new CliError('Give a percentage (70-160), a word (small, normal, large) or a change (+10, -10)', { usage: this.usage });
					const clamped = Math.min(160, Math.max(70, percent));
					return { text: `Interface size is now ${clamped}%${clamped !== percent ? ` (limited from ${percent}%)` : ''}.`, effects: [ui('appearance.font', { percent: clamped })] };
				},
			},
			colorCommand('background', 'page background', 'appearance.background'),
			colorCommand('header', 'header', 'appearance.header'),
			colorCommand('accent', 'accent', 'appearance.accent'),
			{
				name: 'reset',
				usage: 'appearance reset',
				run: () => ({ text: 'Appearance is back to the defaults (light, 100%, default colors).', effects: [ui('appearance.reset')] }),
			},
			{
				name: 'state',
				usage: 'appearance state',
				run: (_args, ctx) => {
					const s = ctx.uiState;
					if (!s) return 'The browser did not report its current appearance.';
					return `mode ${s.mode ?? '?'}, size ${s.fontScale ?? 100}%, background ${s.background ?? 'default'}, header ${s.header ?? 'default'}, accent ${s.accent ?? 'default'}`;
				},
			},
		],
	};
}

export function createLayoutSkill() {
	return {
		name: 'layout',
		commands: [
			{
				name: 'chat',
				usage: 'layout chat <open|close|toggle|maximize|restore|width> [px 320..900]',
				min: 1,
				run({ positional }) {
					const action = positional[0].toLowerCase();
					if (!['open', 'close', 'toggle', 'maximize', 'restore', 'width'].includes(action)) throw new CliError('Action must be open, close, toggle, maximize, restore or width', { usage: this.usage });
					if (action === 'width') {
						const px = Number(positional[1]);
						if (!Number.isFinite(px)) throw new CliError('width needs a number of pixels, e.g. layout chat width 560', { usage: this.usage });
						const clamped = Math.min(900, Math.max(320, Math.round(px)));
						return { text: `Chat panel width is now ${clamped}px.`, effects: [ui('layout.chat', { action: 'width', px: clamped })] };
					}
					return { text: `Chat panel: ${action}.`, effects: [ui('layout.chat', { action })] };
				},
			},
			{
				name: 'go',
				usage: `layout go <${NAVIGATION_PATHS.join('|')}>`,
				min: 1,
				run({ positional }) {
					const wanted = positional[0].toLowerCase();
					const path = NAVIGATION_PATHS.find((item) => item === wanted || item === `/${wanted}`);
					if (!path) throw new CliError(`Unknown page "${positional[0].slice(0, 30)}". Pages: ${NAVIGATION_PATHS.join(', ')}`, { usage: this.usage });
					return { text: `Opening ${path}.`, effects: [ui('layout.navigate', { path })] };
				},
			},
			{
				name: 'state',
				usage: 'layout state',
				run: (_args, ctx) => {
					const s = ctx.uiState;
					return s ? `page ${s.path ?? '?'}, chat ${s.chatOpen ? 'open' : 'closed'}, chat width ${s.chatWidth ?? '?'}px` : 'The browser did not report its layout.';
				},
			},
		],
	};
}
