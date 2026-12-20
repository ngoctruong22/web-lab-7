import { Animation, Frame, Scene, SceneObject, Style } from './scene.model';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Draws a parsed Scene into an <svg> and attaches the animations.
 *
 *  - DOM is built with createElementNS + setAttribute/textContent only: no innerHTML, so nothing the
 *    model wrote can be interpreted as markup (values already passed scene-parser's whitelists).
 *  - Motion uses the Web Animations API (element.animate): each animation becomes one or two
 *    WAAPI animations, a TRANSFORM one (x, y, rotate, scale: composite "add", so a move and a spin on
 *    the same object combine instead of overwriting each other) and a PAINT one (opacity, fill, stroke).
 *  - Rotation/scale happen around the object's center (transform-box: fill-box) or around `pivot`.
 */
export class SceneRenderer {
	private animations: globalThis.Animation[] = [];
	private speed = 1;
	private root: SVGSVGElement | null = null;

	render(svg: SVGSVGElement, scene: Scene): void {
		this.destroy();
		this.root = svg;
		const { width, height, background } = scene.stage;
		svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
		svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');

		const backdrop = svg.ownerDocument.createElementNS(SVG_NS, 'rect');
		set(backdrop, { x: 0, y: 0, width, height, fill: background });
		svg.append(backdrop);

		for (const object of scene.objects) this.build(svg, object);
		this.setSpeed(this.speed);
	}

	get count(): number {
		return this.animations.length;
	}

	get playing(): boolean {
		return this.animations.some((animation) => animation.playState === 'running');
	}

	play(): void {
		this.animations.forEach((animation) => animation.play());
	}

	pause(): void {
		this.animations.forEach((animation) => animation.pause());
	}

	restart(): void {
		this.animations.forEach((animation) => {
			animation.currentTime = 0;
			animation.play();
		});
	}

	setSpeed(speed: number): void {
		this.speed = speed;
		this.animations.forEach((animation) => (animation.playbackRate = speed));
	}

	destroy(): void {
		this.animations.forEach((animation) => animation.cancel());
		this.animations = [];
		this.root?.replaceChildren();
		this.root = null;
	}

	private build(parent: Element, object: SceneObject): void {
		const doc = parent.ownerDocument;
		let element: SVGElement;

		switch (object.type) {
			case 'circle':
				element = doc.createElementNS(SVG_NS, 'circle');
				set(element, { cx: object.x, cy: object.y, r: object.r });
				break;
			case 'ellipse':
				element = doc.createElementNS(SVG_NS, 'ellipse');
				set(element, { cx: object.x, cy: object.y, rx: object.rx, ry: object.ry });
				break;
			case 'rect':
				element = doc.createElementNS(SVG_NS, 'rect');
				set(element, {
					x: object.x - object.width / 2,
					y: object.y - object.height / 2,
					width: object.width,
					height: object.height,
					rx: object.radius,
				});
				break;
			case 'line':
				element = doc.createElementNS(SVG_NS, 'line');
				set(element, { x1: object.x, y1: object.y, x2: object.x2, y2: object.y2 });
				break;
			case 'polygon':
				element = doc.createElementNS(SVG_NS, 'polygon');
				set(element, { points: object.points.map(([x, y]) => `${x},${y}`).join(' ') });
				break;
			case 'path':
				element = doc.createElementNS(SVG_NS, 'path');
				set(element, { d: object.d });
				break;
			case 'text':
				element = doc.createElementNS(SVG_NS, 'text');
				set(element, {
					x: object.x,
					y: object.y,
					'text-anchor': 'middle',
					'dominant-baseline': 'central',
					'font-size': object.fontSize,
					'font-weight': 700,
					'font-family': 'system-ui, -apple-system, Segoe UI, sans-serif',
				});
				element.textContent = object.text;
				break;
			default:
				element = doc.createElementNS(SVG_NS, 'g');
				for (const child of object.children) this.build(element, child);
		}

		if (object.type !== 'group') applyStyle(element, object.style);
		element.setAttribute('data-object-id', object.id);

		if (object.pivot) {
			element.style.transformBox = 'view-box';
			element.style.transformOrigin = `${object.pivot.x}px ${object.pivot.y}px`;
		} else {
			element.style.transformBox = 'fill-box';
			element.style.transformOrigin = 'center';
		}
		parent.append(element);

		if (typeof element.animate === 'function') {
			for (const animation of object.animations) this.attach(element, animation);
		}
	}

	private attach(element: SVGElement, animation: Animation): void {
		const offsets = frameOffsets(animation.frames);
		const timing: KeyframeAnimationOptions = {
			duration: animation.duration,
			delay: animation.delay,
			iterations: animation.iterations,
			direction: animation.direction,
			fill: animation.fill,
			easing: 'linear', // easing lives between frames, so a multi-frame animation is not warped as a whole
		};

		const transformFrames: Keyframe[] = [];
		const paintFrames: Keyframe[] = [];
		const usesTransform = animation.frames.some(hasTransform);

		animation.frames.forEach((frame, index) => {
			const easing = frame.easing ?? animation.easing;
			if (usesTransform) {
				transformFrames.push({
					offset: offsets[index],
					transform: toTransform(frame),
					easing,
				});
			}
			if (hasPaint(frame)) {
				const keyframe: Keyframe = { offset: offsets[index], easing };
				if (frame.opacity !== undefined) keyframe['opacity'] = frame.opacity;
				if (frame.fill !== undefined) keyframe['fill'] = frame.fill;
				if (frame.stroke !== undefined) keyframe['stroke'] = frame.stroke;
				paintFrames.push(keyframe);
			}
		});

		if (usesTransform) {
			this.animations.push(element.animate(transformFrames, { ...timing, composite: 'add' }));
		}
		if (paintFrames.length > 0) {
			this.animations.push(element.animate(paintFrames, timing));
		}
	}
}

function set(element: Element, attributes: Record<string, string | number>): void {
	for (const [name, value] of Object.entries(attributes))
		element.setAttribute(name, String(value));
}

function applyStyle(element: Element, style: Style): void {
	set(element, {
		fill: style.fill,
		stroke: style.stroke,
		'stroke-width': style.strokeWidth,
		opacity: style.opacity,
	});
}

const hasTransform = (frame: Frame): boolean =>
	frame.x !== undefined ||
	frame.y !== undefined ||
	frame.rotate !== undefined ||
	frame.scale !== undefined ||
	frame.scaleX !== undefined ||
	frame.scaleY !== undefined;

const hasPaint = (frame: Frame): boolean =>
	frame.opacity !== undefined || frame.fill !== undefined || frame.stroke !== undefined;

/** Every keyframe of one animation gets the same function list (translate, rotate, scale), as interpolation needs. */
export function toTransform(frame: Frame): string {
	const scaleX = frame.scaleX ?? frame.scale ?? 1;
	const scaleY = frame.scaleY ?? frame.scale ?? 1;
	return `translate(${frame.x ?? 0}px, ${frame.y ?? 0}px) rotate(${frame.rotate ?? 0}deg) scale(${scaleX}, ${scaleY})`;
}

/** Frames without an offset are spread evenly; offsets are made non-decreasing (WAAPI rejects unordered ones). */
export function frameOffsets(frames: Frame[]): number[] {
	const last = Math.max(1, frames.length - 1);
	let previous = 0;
	return frames.map((frame, index) => {
		const wanted = frame.offset ?? index / last;
		previous = Math.min(1, Math.max(previous, wanted));
		return previous;
	});
}
