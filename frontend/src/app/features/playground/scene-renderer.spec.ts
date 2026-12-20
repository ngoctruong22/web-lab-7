import { frameOffsets, SceneRenderer, toTransform } from './scene-renderer';
import { parseScene } from './scene-parser';
import { Scene } from './scene.model';

interface Recorded {
	element: Element;
	keyframes: Keyframe[];
	options: KeyframeAnimationOptions;
	animation: {
		cancel: ReturnType<typeof vi.fn>;
		play: ReturnType<typeof vi.fn>;
		pause: ReturnType<typeof vi.fn>;
		currentTime: number;
		playbackRate: number;
		playState: string;
	};
}

function parse(input: unknown): Scene {
	const result = parseScene(input);
	if (!result.ok) throw new Error(result.errors.join('; '));
	return result.scene;
}

describe('SceneRenderer', () => {
	let svg: SVGSVGElement;
	let recorded: Recorded[];

	beforeEach(() => {
		recorded = [];
		// jsdom has no Web Animations API: record what the renderer asks for
		Object.defineProperty(Element.prototype, 'animate', {
			configurable: true,
			writable: true,
			value(this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
				const animation = {
					cancel: vi.fn(),
					play: vi.fn(),
					pause: vi.fn(),
					currentTime: 5,
					playbackRate: 1,
					playState: 'running',
				};
				recorded.push({ element: this, keyframes, options, animation });
				return animation;
			},
		});
		svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		document.body.append(svg);
	});
	afterEach(() => {
		svg.remove();
		delete (Element.prototype as { animate?: unknown }).animate;
	});

	const scene = () =>
		parse({
			stage: { width: 800, height: 450, background: '#111111' },
			objects: [
				{
					id: 'ball',
					type: 'circle',
					x: 100,
					y: 200,
					r: 30,
					style: { fill: '#ef4444' },
					animations: [
						{
							frames: [
								{ y: 0, opacity: 1 },
								{ y: -80, opacity: 0.4 },
							],
							duration: 900,
							iterations: 'infinite',
							direction: 'alternate',
						},
						{ effect: 'spin' },
					],
				},
				{ id: 'label', type: 'text', x: 400, y: 50, text: '<b>hello</b>', fontSize: 24 },
				{
					id: 'orbit',
					type: 'group',
					pivot: { x: 400, y: 225 },
					x: 400,
					y: 225,
					children: [{ type: 'circle', id: 'planet', x: 460, y: 225, r: 8 }],
					animations: [{ effect: 'spin' }],
				},
			],
		});

	it('builds the SVG from validated data only: shapes, viewBox, background, text as text', () => {
		new SceneRenderer().render(svg, scene());
		expect(svg.getAttribute('viewBox')).toBe('0 0 800 450');
		expect(svg.querySelector('rect')!.getAttribute('fill')).toBe('#111111');

		const ball = svg.querySelector('[data-object-id="ball"]')!;
		expect(ball.tagName).toBe('circle');
		expect(ball.getAttribute('cx')).toBe('100');
		expect(ball.getAttribute('fill')).toBe('#ef4444');

		const label = svg.querySelector('[data-object-id="label"]')!;
		expect(label.textContent).toBe('<b>hello</b>'); // inert text
		expect(label.querySelector('b')).toBeNull();
		expect(svg.querySelectorAll('script, foreignObject, image, a').length).toBe(0);
		expect(
			svg.querySelector('[data-object-id="orbit"] [data-object-id="planet"]'),
		).not.toBeNull();
	});

	it('splits an animation into an additive transform part and a paint part', () => {
		new SceneRenderer().render(svg, scene());
		const forBall = recorded.filter(
			(entry) => entry.element.getAttribute('data-object-id') === 'ball',
		);
		// custom frames -> transform + paint; spin -> transform
		expect(forBall).toHaveLength(3);

		const [transform, paint, spin] = forBall;
		expect(transform.options.composite).toBe('add');
		expect(transform.options.iterations).toBe(Infinity);
		expect(transform.options.direction).toBe('alternate');
		expect(transform.options.easing).toBe('linear');
		expect(transform.keyframes.map((frame) => frame['transform'])).toEqual([
			'translate(0px, 0px) rotate(0deg) scale(1, 1)',
			'translate(0px, -80px) rotate(0deg) scale(1, 1)',
		]);
		expect(paint.options.composite).toBeUndefined();
		expect(paint.keyframes.map((frame) => frame['opacity'])).toEqual([1, 0.4]);
		expect(paint.keyframes.every((frame) => frame['transform'] === undefined)).toBe(true);
		expect(spin.options.composite).toBe('add');
		expect(spin.keyframes.at(-1)!['transform']).toContain('rotate(360deg)');
	});

	it('rotates around the object center, or around the pivot when there is one', () => {
		new SceneRenderer().render(svg, scene());
		const ball = svg.querySelector<SVGElement>('[data-object-id="ball"]')!;
		expect(ball.style.transformBox).toBe('fill-box');
		expect(ball.style.transformOrigin).toContain('center');
		const orbit = svg.querySelector<SVGElement>('[data-object-id="orbit"]')!;
		expect(orbit.style.transformBox).toBe('view-box');
		expect(orbit.style.transformOrigin).toBe('400px 225px');
	});

	it('controls playback of every animation and restarts from the beginning', () => {
		const renderer = new SceneRenderer();
		renderer.render(svg, scene());
		expect(renderer.count).toBe(recorded.length);
		expect(renderer.playing).toBe(true);

		renderer.pause();
		expect(recorded.every((entry) => entry.animation.pause.mock.calls.length === 1)).toBe(true);
		renderer.setSpeed(2);
		expect(recorded.every((entry) => entry.animation.playbackRate === 2)).toBe(true);
		renderer.restart();
		expect(recorded.every((entry) => entry.animation.currentTime === 0)).toBe(true);
		expect(recorded.every((entry) => entry.animation.play.mock.calls.length === 1)).toBe(true);

		renderer.destroy();
		expect(recorded.every((entry) => entry.animation.cancel.mock.calls.length === 1)).toBe(
			true,
		);
		expect(svg.childElementCount).toBe(0);
	});

	it('re-rendering replaces the previous scene and cancels its animations', () => {
		const renderer = new SceneRenderer();
		renderer.render(svg, scene());
		const first = [...recorded];
		renderer.render(svg, parse({ objects: [{ type: 'circle', x: 1, y: 1, r: 5 }] }));
		expect(first.every((entry) => entry.animation.cancel.mock.calls.length === 1)).toBe(true);
		expect(svg.querySelectorAll('[data-object-id]')).toHaveLength(1);
	});

	it('still draws when the browser has no Web Animations API', () => {
		delete (Element.prototype as { animate?: unknown }).animate;
		const renderer = new SceneRenderer();
		renderer.render(svg, scene());
		expect(svg.querySelector('[data-object-id="ball"]')).not.toBeNull();
		expect(renderer.count).toBe(0);
	});
});

describe('keyframe helpers', () => {
	it('toTransform uses the same function list for every frame', () => {
		expect(toTransform({})).toBe('translate(0px, 0px) rotate(0deg) scale(1, 1)');
		expect(toTransform({ x: 5, scale: 2 })).toBe(
			'translate(5px, 0px) rotate(0deg) scale(2, 2)',
		);
		expect(toTransform({ scaleX: 3, scaleY: 0.5, rotate: 90 })).toBe(
			'translate(0px, 0px) rotate(90deg) scale(3, 0.5)',
		);
	});

	it('frameOffsets spreads missing offsets and keeps the list non-decreasing', () => {
		expect(frameOffsets([{}, {}, {}])).toEqual([0, 0.5, 1]);
		expect(frameOffsets([{ offset: 0.6 }, { offset: 0.2 }, {}])).toEqual([0.6, 0.6, 1]);
		expect(frameOffsets([{}])).toEqual([0]);
	});
});
