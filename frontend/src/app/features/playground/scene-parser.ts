import { expandEffect, isEffectName } from './scene-effects';
import {
	Animation,
	Direction,
	Easing,
	FillMode,
	Frame,
	ObjectType,
	ParseResult,
	Scene,
	SceneObject,
	Style,
} from './scene.model';

/**
 * The browser's own parser of the scene the model produced (the server already validated it once; this
 * is the check that counts, because it stands right in front of the DOM). It accepts only a fixed
 * vocabulary: known object types, finite clamped numbers, colors of a safe shape, path data of safe
 * characters, plain text. Anything else is an error or is dropped - nothing is ever interpreted as
 * HTML, a URL or script.
 */
export const SCENE_LIMITS = {
	maxObjects: 60,
	maxDepth: 6,
	maxAnimations: 6,
	maxFrames: 24,
	maxPoints: 24,
	maxPathLength: 600,
	maxTextLength: 60,
	maxCoordinate: 5000,
} as const;

const TYPES: readonly ObjectType[] = [
	'circle',
	'ellipse',
	'rect',
	'line',
	'polygon',
	'path',
	'text',
	'group',
];
const DIRECTIONS: readonly Direction[] = ['normal', 'reverse', 'alternate', 'alternate-reverse'];
const EASINGS: readonly Easing[] = ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out'];
const FILLS: readonly FillMode[] = ['none', 'forwards', 'backwards', 'both'];

const COLOR = /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|hsl)a?\(\s*[-\d.%\s,/]+\))$/i;
const COLOR_WORD = /^[a-z]{3,20}$/i;
const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]+$/;
const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;

export function isSafeColor(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	const trimmed = value.trim();
	return COLOR.test(trimmed) || COLOR_WORD.test(trimmed);
}

class Collector {
	readonly errors: string[] = [];
	add(path: string, message: string): void {
		if (this.errors.length < 12) this.errors.push(`${path}: ${message}`);
	}
}

type Rec = Record<string, unknown>;
const isRecord = (value: unknown): value is Rec =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function num(
	report: Collector,
	path: string,
	value: unknown,
	options: { min?: number; max?: number; fallback?: number } = {},
): number {
	const {
		min = -SCENE_LIMITS.maxCoordinate,
		max = SCENE_LIMITS.maxCoordinate,
		fallback,
	} = options;
	if (value === undefined || value === null || value === '') {
		if (fallback === undefined) report.add(path, 'is required');
		return fallback ?? 0;
	}
	const parsed = typeof value === 'string' ? Number(value) : value;
	if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
		report.add(path, 'must be a number');
		return fallback ?? 0;
	}
	return Math.min(max, Math.max(min, parsed));
}

function color(report: Collector, path: string, value: unknown, fallback: string): string {
	if (value === undefined || value === null) return fallback;
	if (!isSafeColor(value)) {
		report.add(path, 'is not a valid color');
		return fallback;
	}
	return value.trim();
}

function parseFrame(report: Collector, path: string, input: unknown): Frame | null {
	if (!isRecord(input)) {
		report.add(path, 'must be an object');
		return null;
	}
	const frame: Frame = {};
	if (input['offset'] !== undefined)
		frame.offset = num(report, `${path}.offset`, input['offset'], {
			min: 0,
			max: 1,
			fallback: 0,
		});
	for (const key of ['x', 'y'] as const) {
		if (input[key] !== undefined)
			frame[key] = num(report, `${path}.${key}`, input[key], { fallback: 0 });
	}
	if (input['rotate'] !== undefined)
		frame.rotate = num(report, `${path}.rotate`, input['rotate'], {
			min: -3600,
			max: 3600,
			fallback: 0,
		});
	for (const key of ['scale', 'scaleX', 'scaleY'] as const) {
		if (input[key] !== undefined)
			frame[key] = num(report, `${path}.${key}`, input[key], {
				min: 0,
				max: 50,
				fallback: 1,
			});
	}
	if (input['opacity'] !== undefined)
		frame.opacity = num(report, `${path}.opacity`, input['opacity'], {
			min: 0,
			max: 1,
			fallback: 1,
		});
	for (const key of ['fill', 'stroke'] as const) {
		if (input[key] !== undefined) {
			if (isSafeColor(input[key])) frame[key] = (input[key] as string).trim();
			else report.add(`${path}.${key}`, 'is not a valid color');
		}
	}
	if (EASINGS.includes(input['easing'] as Easing)) frame.easing = input['easing'] as Easing;
	return frame;
}

function parseAnimation(report: Collector, path: string, input: unknown): Animation | null {
	if (!isRecord(input)) {
		report.add(path, 'must be an object');
		return null;
	}
	const hasFrames = Array.isArray(input['frames']);
	// a preset together with keyframes is repaired in favour of the keyframes (the server does the same)
	const hasEffect = input['effect'] !== undefined && !hasFrames;
	if (!hasEffect && !hasFrames) {
		report.add(path, 'needs "effect" (a preset name) or "frames" (a list of keyframes)');
		return null;
	}

	const overrides: Partial<Omit<Animation, 'frames'>> = {};
	if (input['duration'] !== undefined)
		overrides.duration = num(report, `${path}.duration`, input['duration'], {
			min: 50,
			max: 60000,
			fallback: 1000,
		});
	if (input['delay'] !== undefined)
		overrides.delay = num(report, `${path}.delay`, input['delay'], {
			min: 0,
			max: 30000,
			fallback: 0,
		});
	if (input['iterations'] === 'infinite') overrides.iterations = Number.POSITIVE_INFINITY;
	else if (input['iterations'] !== undefined)
		overrides.iterations = Math.round(
			num(report, `${path}.iterations`, input['iterations'], {
				min: 1,
				max: 1000,
				fallback: 1,
			}),
		);
	if (DIRECTIONS.includes(input['direction'] as Direction))
		overrides.direction = input['direction'] as Direction;
	if (EASINGS.includes(input['easing'] as Easing)) overrides.easing = input['easing'] as Easing;
	if (FILLS.includes(input['fill'] as FillMode)) overrides.fill = input['fill'] as FillMode;

	if (hasEffect) {
		if (!isEffectName(input['effect'])) {
			report.add(`${path}.effect`, 'unknown preset');
			return null;
		}
		const amplitude =
			input['amplitude'] === undefined
				? undefined
				: num(report, `${path}.amplitude`, input['amplitude'], {
						min: 0,
						max: 2000,
						fallback: 0,
					});
		return expandEffect(input['effect'], amplitude, overrides);
	}

	const rawFrames = input['frames'] as unknown[];
	if (rawFrames.length < 2) report.add(`${path}.frames`, 'needs at least 2 frames');
	if (rawFrames.length > SCENE_LIMITS.maxFrames) report.add(`${path}.frames`, 'too many frames');
	const frames = rawFrames
		.slice(0, SCENE_LIMITS.maxFrames)
		.map((frame, index) => parseFrame(report, `${path}.frames[${index}]`, frame))
		.filter((frame): frame is Frame => frame !== null);
	return {
		duration: 1000,
		delay: 0,
		iterations: 1,
		direction: 'normal',
		easing: 'ease-in-out',
		fill: 'both',
		...overrides,
		frames,
	};
}

function parseStyle(report: Collector, path: string, input: unknown, type: ObjectType): Style {
	const source = isRecord(input) ? input : {};
	const isLine = type === 'line';
	return {
		fill: color(
			report,
			`${path}.style.fill`,
			source['fill'],
			isLine ? 'none' : type === 'text' ? '#f8fafc' : '#e2e8f0',
		),
		stroke: color(
			report,
			`${path}.style.stroke`,
			source['stroke'],
			isLine ? '#e2e8f0' : 'none',
		),
		strokeWidth: num(report, `${path}.style.strokeWidth`, source['strokeWidth'], {
			min: 0,
			max: 50,
			fallback: isLine ? 3 : 0,
		}),
		opacity: num(report, `${path}.style.opacity`, source['opacity'], {
			min: 0,
			max: 1,
			fallback: 1,
		}),
	};
}

interface Counter {
	count: number;
	ids: Set<string>;
}

function parseObject(
	report: Collector,
	path: string,
	input: unknown,
	depth: number,
	counter: Counter,
): SceneObject | null {
	if (!isRecord(input)) {
		report.add(path, 'must be an object');
		return null;
	}
	const type = input['type'] as ObjectType;
	if (!TYPES.includes(type)) {
		report.add(`${path}.type`, 'unknown object type');
		return null;
	}
	counter.count += 1;
	if (counter.count > SCENE_LIMITS.maxObjects) {
		report.add(path, 'too many objects');
		return null;
	}

	let id =
		typeof input['id'] === 'string' && ID.test(input['id'])
			? input['id']
			: `${type}${counter.count}`;
	while (counter.ids.has(id)) id = `${id}_${counter.count}`;
	counter.ids.add(id);

	const animationsInput = Array.isArray(input['animations']) ? input['animations'] : [];
	if (animationsInput.length > SCENE_LIMITS.maxAnimations)
		report.add(`${path}.animations`, 'too many animations');
	const animations = animationsInput
		.slice(0, SCENE_LIMITS.maxAnimations)
		.map((animation, index) =>
			parseAnimation(report, `${path}.animations[${index}]`, animation),
		)
		.filter((animation): animation is Animation => animation !== null);

	const base = {
		id,
		x: num(report, `${path}.x`, input['x'], { fallback: 0 }),
		y: num(report, `${path}.y`, input['y'], { fallback: 0 }),
		animations,
		...(isRecord(input['pivot'])
			? {
					pivot: {
						x: num(report, `${path}.pivot.x`, input['pivot']['x'], { fallback: 0 }),
						y: num(report, `${path}.pivot.y`, input['pivot']['y'], { fallback: 0 }),
					},
				}
			: {}),
	};
	const style = type === 'group' ? undefined : parseStyle(report, path, input['style'], type);

	switch (type) {
		case 'circle':
			return {
				...base,
				type,
				r: num(report, `${path}.r`, input['r'], { min: 1, max: 2000 }),
				style: style!,
			};
		case 'ellipse':
			return {
				...base,
				type,
				rx: num(report, `${path}.rx`, input['rx'], { min: 1, max: 2000 }),
				ry: num(report, `${path}.ry`, input['ry'], { min: 1, max: 2000 }),
				style: style!,
			};
		case 'rect':
			return {
				...base,
				type,
				width: num(report, `${path}.width`, input['width'], { min: 1, max: 4000 }),
				height: num(report, `${path}.height`, input['height'], { min: 1, max: 4000 }),
				radius: num(report, `${path}.radius`, input['radius'], {
					min: 0,
					max: 500,
					fallback: 0,
				}),
				style: style!,
			};
		case 'line':
			return {
				...base,
				type,
				x2: num(report, `${path}.x2`, input['x2']),
				y2: num(report, `${path}.y2`, input['y2']),
				style: style!,
			};
		case 'polygon': {
			const raw = Array.isArray(input['points']) ? input['points'] : [];
			if (raw.length < 3 || raw.length > SCENE_LIMITS.maxPoints) {
				report.add(`${path}.points`, `needs 3 to ${SCENE_LIMITS.maxPoints} points`);
			}
			const points = raw
				.slice(0, SCENE_LIMITS.maxPoints)
				.map((point, index): [number, number] => [
					num(
						report,
						`${path}.points[${index}][0]`,
						Array.isArray(point) ? point[0] : undefined,
						{ fallback: 0 },
					),
					num(
						report,
						`${path}.points[${index}][1]`,
						Array.isArray(point) ? point[1] : undefined,
						{ fallback: 0 },
					),
				]);
			return { ...base, type, points, style: style! };
		}
		case 'path': {
			const d = input['d'];
			if (
				typeof d !== 'string' ||
				d === '' ||
				d.length > SCENE_LIMITS.maxPathLength ||
				!PATH_DATA.test(d)
			) {
				report.add(`${path}.d`, 'must be SVG path data');
				return { ...base, type, d: 'M 0 0', style: style! };
			}
			return { ...base, type, d: d.trim(), style: style! };
		}
		case 'text': {
			const text = input['text'];
			if (typeof text !== 'string' || text.trim() === '')
				report.add(`${path}.text`, 'is required');
			return {
				...base,
				type,
				text: typeof text === 'string' ? text.slice(0, SCENE_LIMITS.maxTextLength) : '',
				fontSize: num(report, `${path}.fontSize`, input['fontSize'], {
					min: 8,
					max: 200,
					fallback: 32,
				}),
				style: style!,
			};
		}
		default: {
			// group
			let children: SceneObject[] = [];
			if (depth >= SCENE_LIMITS.maxDepth) {
				report.add(path, 'groups are nested too deeply');
			} else {
				const raw = Array.isArray(input['children']) ? input['children'] : [];
				if (raw.length === 0) report.add(`${path}.children`, 'a group needs children');
				children = raw
					.map((child, index) =>
						parseObject(
							report,
							`${path}.children[${index}]`,
							child,
							depth + 1,
							counter,
						),
					)
					.filter((child): child is SceneObject => child !== null);
			}
			return { ...base, type: 'group', children };
		}
	}
}

export function parseScene(input: unknown): ParseResult {
	const report = new Collector();
	if (!isRecord(input)) return { ok: false, errors: ['scene: must be an object'] };

	const stage = isRecord(input['stage']) ? input['stage'] : {};
	const scene: Scene = {
		title: typeof input['title'] === 'string' ? input['title'].slice(0, 80) : 'Untitled scene',
		...(input['ttlMs'] !== undefined && input['ttlMs'] !== null && input['ttlMs'] !== ''
			? { ttlMs: Math.round(num(report, 'ttlMs', input['ttlMs'], { min: 500, max: 600_000, fallback: 10_000 })) }
			: {}),
		stage: {
			width: num(report, 'stage.width', stage['width'], {
				min: 200,
				max: 1600,
				fallback: 800,
			}),
			height: num(report, 'stage.height', stage['height'], {
				min: 150,
				max: 1000,
				fallback: 450,
			}),
			background: color(report, 'stage.background', stage['background'], '#0f172a'),
		},
		objects: [],
	};
	if (!Array.isArray(input['objects']) || input['objects'].length === 0) {
		report.add('objects', 'must be a non-empty array');
	} else {
		const counter: Counter = { count: 0, ids: new Set() };
		scene.objects = input['objects']
			.map((object, index) => parseObject(report, `objects[${index}]`, object, 0, counter))
			.filter((object): object is SceneObject => object !== null);
	}
	return report.errors.length > 0 ? { ok: false, errors: report.errors } : { ok: true, scene };
}
