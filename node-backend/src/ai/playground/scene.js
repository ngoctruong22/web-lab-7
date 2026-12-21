/**
 * Scene schema of the LLM playground, and the validator that stands between the model and the client.
 *
 * The model produces a Scene (JSON): stage + objects, each object with animations made of keyframes
 * ("frames") or of a named preset ("effect"). normalizeScene() accepts what a model realistically emits
 * (numbers as strings, missing ids, out-of-range values), clamps what can be clamped, drops unknown
 * keys and returns a list of readable errors for what cannot be repaired. Those errors are fed back to
 * the model for one retry. The browser parses the scene AGAIN with its own strict parser before drawing
 * anything: this file is a convenience for the model, not the security boundary.
 */
export const SCENE_VERSION = 1;

export const EFFECTS = Object.freeze({
	spin: 'rotate a full turn, forever (amplitude ignored)',
	pulse: 'scale up and back, forever (amplitude = extra scale, default 0.2)',
	bounce: 'jump up and fall back, forever (amplitude = height in px, default 60)',
	float: 'drift up and down slowly, forever (amplitude = px, default 12)',
	shake: 'quick horizontal jitter, forever (amplitude = px, default 8)',
	wobble: 'rock left and right, forever (amplitude = degrees, default 12)',
	blink: 'fade out and in, forever',
	'fade-in': 'appear once',
	'fade-out': 'disappear once',
	'slide-in': 'enter from the left once (amplitude = distance px, default 200)',
	'zoom-in': 'grow from nothing once',
});

export const OBJECT_TYPES = Object.freeze(['circle', 'ellipse', 'rect', 'line', 'polygon', 'path', 'text', 'group']);
const DIRECTIONS = ['normal', 'reverse', 'alternate', 'alternate-reverse'];
const EASINGS = ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out'];
const FILLS = ['none', 'forwards', 'backwards', 'both'];

export const LIMITS = Object.freeze({
	maxObjects: 60,
	maxDepth: 6,
	maxAnimations: 6,
	maxFrames: 24,
	maxPoints: 24,
	maxPathLength: 600,
	maxTextLength: 60,
	maxCoordinate: 5_000,
	maxJsonBytes: 60_000,
});

const COLOR = /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgb|hsl)a?\(\s*[-\d.%\s,/]+\))$/i;
const COLOR_WORD = /^[a-z]{3,20}$/i;
const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]+$/;
const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;

export function isColor(value) {
	return typeof value === 'string' && (COLOR.test(value.trim()) || COLOR_WORD.test(value.trim()));
}

class Report {
	constructor() {
		this.errors = [];
	}

	add(path, message) {
		if (this.errors.length < 12) this.errors.push(`${path}: ${message}`);
	}
}

function number(report, path, value, { min = -LIMITS.maxCoordinate, max = LIMITS.maxCoordinate, fallback, label = 'a number' } = {}) {
	if (value === undefined || value === null || value === '') {
		if (fallback === undefined) report.add(path, `is required (${label})`);
		return fallback;
	}
	const parsed = typeof value === 'string' ? Number(value) : value;
	if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
		report.add(path, `must be ${label}`);
		return fallback;
	}
	return Math.min(max, Math.max(min, parsed));
}

function color(report, path, value, fallback) {
	if (value === undefined || value === null) return fallback;
	if (!isColor(value)) {
		report.add(path, `"${String(value).slice(0, 30)}" is not a color (use #rrggbb, rgb(), hsl() or a color name)`);
		return fallback;
	}
	return value.trim();
}

function normalizeFrame(report, path, frame) {
	if (typeof frame !== 'object' || frame === null) {
		report.add(path, 'must be an object');
		return null;
	}
	const result = {};
	if (frame.offset !== undefined) result.offset = number(report, `${path}.offset`, frame.offset, { min: 0, max: 1, fallback: undefined, label: 'a number from 0 to 1' });
	for (const key of ['x', 'y']) {
		if (frame[key] !== undefined) result[key] = number(report, `${path}.${key}`, frame[key], { fallback: 0 });
	}
	if (frame.rotate !== undefined) result.rotate = number(report, `${path}.rotate`, frame.rotate, { min: -3_600, max: 3_600, fallback: 0 });
	for (const key of ['scale', 'scaleX', 'scaleY']) {
		if (frame[key] !== undefined) result[key] = number(report, `${path}.${key}`, frame[key], { min: 0, max: 50, fallback: 1 });
	}
	if (frame.opacity !== undefined) result.opacity = number(report, `${path}.opacity`, frame.opacity, { min: 0, max: 1, fallback: 1 });
	for (const key of ['fill', 'stroke']) {
		if (frame[key] !== undefined) result[key] = color(report, `${path}.${key}`, frame[key], undefined);
	}
	if (frame.easing !== undefined && EASINGS.includes(frame.easing)) result.easing = frame.easing;
	return result;
}

function normalizeAnimation(report, path, animation) {
	if (typeof animation !== 'object' || animation === null) {
		report.add(path, 'must be an object');
		return null;
	}
	let hasEffect = animation.effect !== undefined;
	const hasFrames = Array.isArray(animation.frames);
	if (hasEffect && hasFrames) {
		delete animation.effect;
		hasEffect = false;
	}
	if (hasEffect === hasFrames) {
		report.add(path, 'needs exactly one of "effect" (a preset name) or "frames" (a list of keyframes)');
		return null;
	}
	const result = {
		duration: number(report, `${path}.duration`, animation.duration, { min: 50, max: 60_000, fallback: 1_000, label: 'milliseconds' }),
		delay: number(report, `${path}.delay`, animation.delay, { min: 0, max: 30_000, fallback: 0, label: 'milliseconds' }),
		iterations: 1,
		direction: DIRECTIONS.includes(animation.direction) ? animation.direction : 'normal',
		easing: EASINGS.includes(animation.easing) ? animation.easing : 'ease-in-out',
		fill: FILLS.includes(animation.fill) ? animation.fill : 'both',
	};
	if (animation.iterations === 'infinite' || animation.iterations === Infinity) result.iterations = 'infinite';
	else if (animation.iterations !== undefined) result.iterations = Math.round(number(report, `${path}.iterations`, animation.iterations, { min: 1, max: 1_000, fallback: 1, label: 'a count or "infinite"' }));

	if (hasEffect) {
		if (!Object.hasOwn(EFFECTS, animation.effect)) {
			report.add(`${path}.effect`, `unknown preset "${String(animation.effect).slice(0, 30)}"; use one of: ${Object.keys(EFFECTS).join(', ')}`);
			return null;
		}
		result.effect = animation.effect;
		if (animation.amplitude !== undefined) result.amplitude = number(report, `${path}.amplitude`, animation.amplitude, { min: 0, max: 2_000, fallback: undefined });
		// effects bring their own timing defaults unless the model set them
		for (const key of ['duration', 'iterations', 'direction', 'easing', 'fill']) {
			if (animation[key] === undefined) delete result[key];
		}
	} else {
		if (animation.frames.length < 2) report.add(`${path}.frames`, 'needs at least 2 frames');
		if (animation.frames.length > LIMITS.maxFrames) report.add(`${path}.frames`, `at most ${LIMITS.maxFrames} frames`);
		result.frames = animation.frames
			.slice(0, LIMITS.maxFrames)
			.map((frame, index) => normalizeFrame(report, `${path}.frames[${index}]`, frame))
			.filter(Boolean);
	}
	return result;
}

function normalizeStyle(report, path, style, type) {
	const source = typeof style === 'object' && style !== null ? style : {};
	const isLine = type === 'line';
	return {
		fill: color(report, `${path}.style.fill`, source.fill, isLine ? 'none' : type === 'text' ? '#f8fafc' : '#e2e8f0'),
		stroke: color(report, `${path}.style.stroke`, source.stroke, isLine ? '#e2e8f0' : 'none'),
		strokeWidth: number(report, `${path}.style.strokeWidth`, source.strokeWidth, { min: 0, max: 50, fallback: isLine ? 3 : 0 }),
		opacity: number(report, `${path}.style.opacity`, source.opacity, { min: 0, max: 1, fallback: 1 }),
	};
}

function normalizeObject(report, path, input, depth, usedIds, counter) {
	if (typeof input !== 'object' || input === null) {
		report.add(path, 'must be an object');
		return null;
	}
	if (!OBJECT_TYPES.includes(input.type)) {
		report.add(`${path}.type`, `"${String(input.type).slice(0, 20)}" is not one of: ${OBJECT_TYPES.join(', ')}`);
		return null;
	}
	counter.count += 1;
	if (counter.count > LIMITS.maxObjects) {
		report.add(path, `too many objects (limit ${LIMITS.maxObjects})`);
		return null;
	}
	const type = input.type;
	let id = typeof input.id === 'string' && ID.test(input.id) ? input.id : `${type}${counter.count}`;
	while (usedIds.has(id)) id = `${id}_${counter.count}`;
	usedIds.add(id);

	const object = { id, type, x: number(report, `${path}.x`, input.x, { fallback: 0 }), y: number(report, `${path}.y`, input.y, { fallback: 0 }) };
	switch (type) {
		case 'circle':
			object.r = number(report, `${path}.r`, input.r, { min: 1, max: 2_000, label: 'a radius in px' });
			break;
		case 'ellipse':
			object.rx = number(report, `${path}.rx`, input.rx, { min: 1, max: 2_000, label: 'a radius in px' });
			object.ry = number(report, `${path}.ry`, input.ry, { min: 1, max: 2_000, label: 'a radius in px' });
			break;
		case 'rect':
			object.width = number(report, `${path}.width`, input.width, { min: 1, max: 4_000, label: 'a width in px' });
			object.height = number(report, `${path}.height`, input.height, { min: 1, max: 4_000, label: 'a height in px' });
			object.radius = number(report, `${path}.radius`, input.radius, { min: 0, max: 500, fallback: 0 });
			break;
		case 'line':
			object.x2 = number(report, `${path}.x2`, input.x2, { label: 'the end x' });
			object.y2 = number(report, `${path}.y2`, input.y2, { label: 'the end y' });
			break;
		case 'polygon': {
			const points = Array.isArray(input.points) ? input.points : [];
			if (points.length < 3 || points.length > LIMITS.maxPoints) {
				report.add(`${path}.points`, `needs 3 to ${LIMITS.maxPoints} points like [[x,y],[x,y],[x,y]]`);
			}
			object.points = points.slice(0, LIMITS.maxPoints).map((point, index) => [
				number(report, `${path}.points[${index}][0]`, Array.isArray(point) ? point[0] : undefined, { fallback: 0 }),
				number(report, `${path}.points[${index}][1]`, Array.isArray(point) ? point[1] : undefined, { fallback: 0 }),
			]);
			break;
		}
		case 'path':
			if (typeof input.d !== 'string' || input.d.length === 0 || input.d.length > LIMITS.maxPathLength || !PATH_DATA.test(input.d)) {
				report.add(`${path}.d`, `must be SVG path data (letters MLHVCSQTAZ, numbers; max ${LIMITS.maxPathLength} chars)`);
			} else {
				object.d = input.d.trim();
			}
			break;
		case 'text':
			if (typeof input.text !== 'string' || input.text.trim() === '') report.add(`${path}.text`, 'is required (a short string)');
			else object.text = input.text.slice(0, LIMITS.maxTextLength);
			object.fontSize = number(report, `${path}.fontSize`, input.fontSize, { min: 8, max: 200, fallback: 32 });
			break;
		case 'group': {
			if (depth >= LIMITS.maxDepth) {
				report.add(path, `groups can be nested ${LIMITS.maxDepth} levels at most`);
				object.children = [];
			} else {
				const children = Array.isArray(input.children) ? input.children : [];
				if (children.length === 0) report.add(`${path}.children`, 'a group needs at least one child object');
				object.children = children
					.map((child, index) => normalizeObject(report, `${path}.children[${index}]`, child, depth + 1, usedIds, counter))
					.filter(Boolean);
			}
			break;
		}
		default:
	}
	if (type !== 'group') object.style = normalizeStyle(report, path, input.style, type);
	if (type === 'group' && !(input.pivot && typeof input.pivot === 'object') && (input.x !== undefined || input.y !== undefined)) {
		object.pivot = { x: object.x, y: object.y }; // documented: x, y of a group is its pivot
	}
	if (input.pivot && typeof input.pivot === 'object') {
		object.pivot = {
			x: number(report, `${path}.pivot.x`, input.pivot.x, { fallback: 0 }),
			y: number(report, `${path}.pivot.y`, input.pivot.y, { fallback: 0 }),
		};
	}
	const animations = Array.isArray(input.animations) ? input.animations : [];
	if (animations.length > LIMITS.maxAnimations) report.add(`${path}.animations`, `at most ${LIMITS.maxAnimations} animations per object`);
	object.animations = animations
		.slice(0, LIMITS.maxAnimations)
		.map((animation, index) => normalizeAnimation(report, `${path}.animations[${index}]`, animation))
		.filter(Boolean);
	return object;
}

/** @returns {{ok: true, scene: object} | {ok: false, errors: string[]}} */
export function normalizeScene(input) {
	const report = new Report();
	if (typeof input !== 'object' || input === null || Array.isArray(input)) {
		return { ok: false, errors: ['scene: must be a JSON object with "objects"'] };
	}
	const stageInput = typeof input.stage === 'object' && input.stage !== null ? input.stage : {};
	const scene = {
		version: SCENE_VERSION,
		title: typeof input.title === 'string' ? input.title.slice(0, 80) : 'Untitled scene',
		...(input.ttlMs !== undefined && input.ttlMs !== null && input.ttlMs !== ''
			? { ttlMs: Math.round(number(report, 'ttlMs', input.ttlMs, { min: 500, max: 600_000, fallback: 10_000 })) }
			: {}),
		stage: {
			width: number(report, 'stage.width', stageInput.width, { min: 200, max: 1_600, fallback: 800 }),
			height: number(report, 'stage.height', stageInput.height, { min: 150, max: 1_000, fallback: 450 }),
			background: color(report, 'stage.background', stageInput.background, '#0f172a'),
		},
		objects: [],
	};
	if (!Array.isArray(input.objects) || input.objects.length === 0) {
		report.add('objects', 'must be a non-empty array of objects');
	} else {
		const usedIds = new Set();
		const counter = { count: 0 };
		scene.objects = input.objects
			.map((object, index) => normalizeObject(report, `objects[${index}]`, object, 0, usedIds, counter))
			.filter(Boolean);
	}
	if (report.errors.length > 0) return { ok: false, errors: report.errors };
	if (Buffer.byteLength(JSON.stringify(scene)) > LIMITS.maxJsonBytes) {
		return { ok: false, errors: [`scene: too large (limit ${LIMITS.maxJsonBytes} bytes); use fewer objects or frames`] };
	}
	return { ok: true, scene };
}
