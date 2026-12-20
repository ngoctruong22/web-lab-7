/**
 * Ready-made scene templates. The model is told to prefer them ("template" + a few params): the output
 * is tiny, always valid and always looks decent. Each template documents its params so the same table
 * feeds the prompt, the REST catalog and the validation of the values the model passes.
 */
const COLORS = [
	[/красн|\bred\b|\bđỏ/i, '#ef4444'],
	[/син|голуб|\bblue\b|xanh dương|xanh da trời|\bxanh\b(?! lá| lục)/i, '#3b82f6'],
	[/зел[её]н|\bgreen\b|xanh lá|xanh lục/i, '#22c55e'],
	[/ж[её]лт|\byellow\b|\bvàng/i, '#eab308'],
	[/оранж|\borange\b|\bcam\b/i, '#f97316'],
	[/фиолет|\bpurple\b|\btím/i, '#a855f7'],
	[/розов|\bpink\b|\bhồng/i, '#ec4899'],
	[/бел(ый|ая|ое|ые|ого)?\b|\bwhite\b|\btrắng/i, '#f8fafc'],
	[/ч[её]рн|\bblack\b|\bđen\b/i, '#1e293b'],
];

function mulberry32(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

const WIDTH = 800;
const HEIGHT = 450;
const CX = WIDTH / 2;
const CY = HEIGHT / 2;
const stage = (title, background = '#0f172a') => ({ version: 1, title, stage: { width: WIDTH, height: HEIGHT, background } });
const round = (value) => Math.round(value * 10) / 10;

export const TEMPLATES = Object.freeze({
	'bouncing-ball': {
		title: 'Bouncing balls',
		description: 'One or more balls bouncing on the ground with a squashing shadow.',
		params: {
			color: { type: 'color', default: '#ef4444', description: 'ball color' },
			count: { type: 'int', default: 1, min: 1, max: 5, description: 'number of balls' },
			speed: { type: 'number', default: 1, min: 0.4, max: 3, description: 'animation speed multiplier' },
		},
		build({ color, count, speed }) {
			const ground = HEIGHT - 70;
			const objects = [{ id: 'ground', type: 'rect', x: CX, y: ground + 10, width: WIDTH - 80, height: 6, radius: 3, style: { fill: '#334155' } }];
			for (let i = 0; i < count; i += 1) {
				const x = round(CX + (i - (count - 1) / 2) * 120);
				const duration = round(900 / speed);
				const delay = Math.round(i * 150 / speed);
				objects.push({
					id: `shadow${i + 1}`, type: 'ellipse', x, y: ground + 8, rx: 34, ry: 6, style: { fill: '#020617', opacity: 0.45 },
					animations: [{ frames: [{ scaleX: 1, opacity: 0.5 }, { scaleX: 0.45, opacity: 0.15 }], duration, delay, iterations: 'infinite', direction: 'alternate', easing: 'ease-in-out' }],
				}, {
					id: `ball${i + 1}`, type: 'circle', x, y: ground - 30, r: 30, style: { fill: color, stroke: '#ffffff', strokeWidth: 2, opacity: 1 },
					animations: [
						{ frames: [{ y: 0, easing: 'ease-in' }, { y: -230 }], duration, delay, iterations: 'infinite', direction: 'alternate', easing: 'ease-out' },
						{ frames: [{ scaleY: 1, scaleX: 1 }, { scaleY: 0.82, scaleX: 1.15, offset: 0.04 }, { scaleY: 1, scaleX: 1, offset: 0.14 }, { scaleY: 1, scaleX: 1 }], duration: duration * 2, delay, iterations: 'infinite', easing: 'linear' },
					],
				});
			}
			return { ...stage('Bouncing balls'), objects };
		},
	},

	'solar-system': {
		title: 'Solar system',
		description: 'A pulsing sun with planets on orbits (each planet is a rotating group).',
		params: {
			planets: { type: 'int', default: 4, min: 1, max: 6, description: 'number of planets' },
			sun: { type: 'color', default: '#facc15', description: 'sun color' },
		},
		build({ planets, sun }) {
			const palette = ['#94a3b8', '#fb923c', '#38bdf8', '#f87171', '#a78bfa', '#34d399'];
			const objects = [];
			for (let i = 0; i < planets; i += 1) {
				objects.push({ id: `orbit${i + 1}`, type: 'circle', x: CX, y: CY, r: 60 + i * 34, style: { fill: 'none', stroke: '#1e293b', strokeWidth: 1.5 } });
			}
			objects.push({
				id: 'sun', type: 'circle', x: CX, y: CY, r: 30, style: { fill: sun },
				animations: [{ effect: 'pulse', amplitude: 0.12, duration: 2400 }],
			});
			for (let i = 0; i < planets; i += 1) {
				const radius = 60 + i * 34;
				objects.push({
					id: `system${i + 1}`, type: 'group', x: CX, y: CY, pivot: { x: CX, y: CY },
					children: [{ id: `planet${i + 1}`, type: 'circle', x: CX + radius, y: CY, r: 8 + (i % 3) * 3, style: { fill: palette[i % palette.length] } }],
					animations: [{ frames: [{ rotate: 0 }, { rotate: 360 }], duration: 5000 + i * 2600, iterations: 'infinite', easing: 'linear' }],
				});
			}
			return { ...stage('Solar system', '#020617'), objects };
		},
	},

	spinner: {
		title: 'Loading spinner',
		description: 'A ring of dots that fade in sequence, like a loading indicator.',
		params: {
			color: { type: 'color', default: '#38bdf8', description: 'dot color' },
			dots: { type: 'int', default: 8, min: 4, max: 16, description: 'number of dots' },
		},
		build({ color, dots }) {
			const objects = [];
			const duration = 1_200;
			for (let i = 0; i < dots; i += 1) {
				const angle = (i / dots) * Math.PI * 2 - Math.PI / 2;
				objects.push({
					id: `dot${i + 1}`, type: 'circle', x: round(CX + Math.cos(angle) * 70), y: round(CY + Math.sin(angle) * 70), r: 10,
					style: { fill: color },
					animations: [{ frames: [{ opacity: 1, scale: 1 }, { opacity: 0.15, scale: 0.6 }], duration, delay: Math.round((i / dots) * duration), iterations: 'infinite', direction: 'normal', easing: 'ease-in-out' }],
				});
			}
			objects.push({ id: 'label', type: 'text', x: CX, y: CY + 6, text: 'Loading', fontSize: 22, style: { fill: '#94a3b8' }, animations: [{ effect: 'blink', duration: 1_600 }] });
			return { ...stage('Loading spinner'), objects };
		},
	},

	heartbeat: {
		title: 'Heartbeat',
		description: 'A heart that beats with a short caption.',
		params: {
			color: { type: 'color', default: '#ef4444', description: 'heart color' },
			text: { type: 'string', default: 'Love', maxLength: 30, description: 'caption below the heart' },
		},
		build({ color, text }) {
			const heart = `M ${CX} ${CY + 55} C ${CX - 110} ${CY - 10}, ${CX - 60} ${CY - 100}, ${CX} ${CY - 40} C ${CX + 60} ${CY - 100}, ${CX + 110} ${CY - 10}, ${CX} ${CY + 55} Z`;
			return {
				...stage('Heartbeat'),
				objects: [
					{ id: 'glow', type: 'circle', x: CX, y: CY, r: 110, style: { fill: color, opacity: 0.12 }, animations: [{ frames: [{ scale: 0.9, opacity: 0.05 }, { scale: 1.25, opacity: 0.2 }], duration: 900, iterations: 'infinite', direction: 'alternate' }] },
					{
						id: 'heart', type: 'path', d: heart, x: CX, y: CY, style: { fill: color },
						animations: [{ frames: [{ scale: 1 }, { scale: 1.18, offset: 0.15 }, { scale: 1, offset: 0.3 }, { scale: 1.1, offset: 0.45 }, { scale: 1 }], duration: 1_100, iterations: 'infinite', easing: 'ease-in-out' }],
					},
					{ id: 'caption', type: 'text', x: CX, y: CY + 125, text, fontSize: 30, style: { fill: '#e2e8f0' }, animations: [{ effect: 'fade-in', duration: 900 }] },
				],
			};
		},
	},

	rain: {
		title: 'Rain',
		description: 'A cloud with falling drops.',
		params: {
			drops: { type: 'int', default: 22, min: 5, max: 40, description: 'number of drops' },
			color: { type: 'color', default: '#60a5fa', description: 'drop color' },
		},
		build({ drops, color }) {
			const random = mulberry32(42);
			const objects = [{
				id: 'cloud', type: 'group', x: CX, y: 90,
				children: [
					{ id: 'cloud1', type: 'circle', x: CX - 70, y: 90, r: 45, style: { fill: '#64748b' } },
					{ id: 'cloud2', type: 'circle', x: CX, y: 70, r: 58, style: { fill: '#94a3b8' } },
					{ id: 'cloud3', type: 'circle', x: CX + 75, y: 92, r: 42, style: { fill: '#64748b' } },
					{ id: 'cloud4', type: 'rect', x: CX, y: 112, width: 220, height: 40, radius: 20, style: { fill: '#64748b' } },
				],
				animations: [{ effect: 'float', amplitude: 6, duration: 3_500 }],
			}];
			for (let i = 0; i < drops; i += 1) {
				const x = round(CX - 150 + random() * 300);
				const duration = Math.round(700 + random() * 600);
				objects.push({
					id: `drop${i + 1}`, type: 'line', x, y: 150, x2: x - 4, y2: 166, style: { stroke: color, strokeWidth: 3, opacity: 0.9 },
					animations: [{ frames: [{ y: 0, opacity: 0 }, { y: 20, opacity: 1, offset: 0.15 }, { y: 250, opacity: 1, offset: 0.9 }, { y: 270, opacity: 0 }], duration, delay: Math.round(random() * 1_200), iterations: 'infinite', easing: 'linear' }],
				});
			}
			return { ...stage('Rain', '#0b1220'), objects };
		},
	},

	wave: {
		title: 'Wave',
		description: 'A row of dots moving in a wave.',
		params: {
			dots: { type: 'int', default: 11, min: 5, max: 21, description: 'number of dots' },
			hue: { type: 'int', default: 200, min: 0, max: 360, description: 'base hue 0-360' },
		},
		build({ dots, hue }) {
			const objects = [];
			const gap = 640 / (dots - 1);
			for (let i = 0; i < dots; i += 1) {
				objects.push({
					id: `dot${i + 1}`, type: 'circle', x: round(80 + i * gap), y: CY, r: 14, style: { fill: `hsl(${(hue + i * 12) % 360}, 80%, 60%)` },
					animations: [{ frames: [{ y: -70, scale: 1.2 }, { y: 70, scale: 0.8 }], duration: 1_300, delay: Math.round(i * 110), iterations: 'infinite', direction: 'alternate', easing: 'ease-in-out' }],
				});
			}
			return { ...stage('Wave'), objects };
		},
	},

	'traffic-light': {
		title: 'Traffic light',
		description: 'A traffic light cycling red, yellow, green (keyframes with offsets).',
		params: {},
		build() {
			const lamp = (id, y, on, from, to) => ({
				id, type: 'circle', x: CX, y, r: 36, style: { fill: on, opacity: 0.15, stroke: '#0f172a', strokeWidth: 4 },
				animations: [{ frames: [{ offset: 0, opacity: 0.15 }, { offset: from, opacity: 0.15 }, { offset: from + 0.001, opacity: 1 }, { offset: to, opacity: 1 }, { offset: to + 0.001, opacity: 0.15 }, { offset: 1, opacity: 0.15 }], duration: 6_000, iterations: 'infinite', easing: 'linear' }],
			});
			return {
				...stage('Traffic light'),
				objects: [
					{ id: 'body', type: 'rect', x: CX, y: CY, width: 120, height: 300, radius: 24, style: { fill: '#1e293b', stroke: '#475569', strokeWidth: 4 } },
					lamp('red', CY - 95, '#ef4444', 0, 0.4),
					lamp('yellow', CY, '#facc15', 0.4, 0.5),
					lamp('green', CY + 95, '#22c55e', 0.5, 0.9),
				],
			};
		},
	},

	banner: {
		title: 'Text banner',
		description: 'A headline that slides in, with an underline that grows and a gentle pulse.',
		params: {
			text: { type: 'string', default: 'Hello!', maxLength: 40, description: 'the headline' },
			color: { type: 'color', default: '#f8fafc', description: 'text color' },
		},
		build({ text, color }) {
			return {
				...stage('Text banner'),
				objects: [
					{ id: 'headline', type: 'text', x: CX, y: CY, text, fontSize: text.length > 18 ? 44 : 72, style: { fill: color }, animations: [{ effect: 'slide-in', amplitude: 300, duration: 900, easing: 'ease-out' }, { effect: 'pulse', amplitude: 0.04, delay: 900, duration: 2_000 }] },
					{ id: 'underline', type: 'rect', x: CX, y: CY + 40, width: 360, height: 6, radius: 3, style: { fill: '#38bdf8' }, animations: [{ frames: [{ scaleX: 0 }, { scaleX: 1 }], duration: 1_000, delay: 500, easing: 'ease-out' }] },
				],
			};
		},
	},
});

export function listTemplates() {
	return Object.entries(TEMPLATES).map(([id, template]) => ({
		id,
		title: template.title,
		description: template.description,
		params: Object.fromEntries(Object.entries(template.params).map(([name, spec]) => [name, { ...spec }])),
	}));
}

export function coerceParams(spec, input) {
	const source = typeof input === 'object' && input !== null ? input : {};
	const result = {};
	for (const [name, rule] of Object.entries(spec)) {
		const value = source[name];
		if (rule.type === 'color') {
			result[name] = typeof value === 'string' && /^(#[0-9a-f]{3,8}|[a-z]{3,20}|(rgb|hsl)a?\([-\d.%\s,/]+\))$/i.test(value.trim()) ? value.trim() : rule.default;
		} else if (rule.type === 'int' || rule.type === 'number') {
			const parsed = Number(value);
			const base = Number.isFinite(parsed) && value !== null && value !== '' && value !== undefined ? parsed : rule.default;
			const clamped = Math.min(rule.max, Math.max(rule.min, base));
			result[name] = rule.type === 'int' ? Math.round(clamped) : clamped;
		} else {
			result[name] = typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, rule.maxLength ?? 60) : rule.default;
		}
	}
	return result;
}

/** @returns {{ok: true, scene: object} | {ok: false, errors: string[]}} the scene is NOT yet normalized. */
export function buildFromTemplate(id, params) {
	if (!Object.hasOwn(TEMPLATES, id)) {
		return { ok: false, errors: [`template: unknown template "${String(id).slice(0, 30)}"; available: ${Object.keys(TEMPLATES).join(', ')}`] };
	}
	const template = TEMPLATES[id];
	return { ok: true, scene: template.build(coerceParams(template.params, params)) };
}

/** Keyword routing (Russian / English / Vietnamese) used when the model gives nothing usable, and by the mock LLM. */
export function guessTemplate(prompt) {
	const text = String(prompt ?? '');
	const lower = text.toLowerCase();
	const params = {};
	for (const [pattern, hex] of COLORS) {
		if (pattern.test(lower)) {
			params.color = hex;
			break;
		}
	}
	const count = /(\d{1,2})/.exec(lower);

	const rules = [
		['solar-system', /солнечн|планет|орбит|solar|planet|orbit|hệ mặt trời|hành tinh|quỹ đạo/],
		['bouncing-ball', /мяч|шар|прыг|ball|bounc|nảy|bóng/],
		['traffic-light', /светофор|traffic|đèn giao thông/],
		['heartbeat', /сердц|пульс|heart|trái tim|nhịp tim|tim\b/],
		['rain', /дожд|капл|rain|drop|mưa|giọt/],
		['wave', /волн|wave|sóng/],
		['spinner', /загрузк|крут|spinner|loading|đang tải|xoay tròn/],
	];
	for (const [template, pattern] of rules) {
		if (!pattern.test(lower)) continue;
		if (count) {
			const n = Number(count[1]);
			if (template === 'bouncing-ball') params.count = n;
			if (template === 'solar-system') params.planets = n;
			if (template === 'rain') params.drops = n;
			if (template === 'wave') params.dots = n;
			if (template === 'spinner') params.dots = n;
		}
		if (template === 'solar-system' && params.color) {
			params.sun = params.color;
			delete params.color;
		}
		if (template === 'heartbeat') {
			const quoted = /["«“](.{1,30})["»”]/.exec(text);
			if (quoted) params.text = quoted[1];
		}
		return { template, params };
	}
	const quoted = /["«“](.{1,40})["»”]/.exec(text);
	params.text = (quoted ? quoted[1] : text.replace(/^[\s\\/]*(idiot)?\s*/i, '')).slice(0, 40) || 'Hello!';
	return { template: 'banner', params };
}
