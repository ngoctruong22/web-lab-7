import { parseScene, SCENE_LIMITS } from './scene-parser';
import { Scene } from './scene.model';

const ok = (input: unknown): Scene => {
	const result = parseScene(input);
	if (!result.ok) throw new Error(result.errors.join('; '));
	return result.scene;
};
const errors = (input: unknown): string => {
	const result = parseScene(input);
	return result.ok ? '' : result.errors.join('\n');
};

describe('parseScene', () => {
	it('accepts a minimal scene and fills defaults', () => {
		const scene = ok({ objects: [{ type: 'circle', x: 10, y: 20, r: 5 }] });
		expect(scene.stage).toEqual({ width: 800, height: 450, background: '#0f172a' });
		expect(scene.objects[0]).toMatchObject({
			id: 'circle1',
			type: 'circle',
			x: 10,
			y: 20,
			r: 5,
			animations: [],
		});
	});

	it('clamps numbers, accepts numeric strings and unique-ifies ids', () => {
		const scene = ok({
			stage: { width: 99999, height: '300' },
			objects: [
				{ type: 'circle', id: 'a', x: '1e9', y: 0, r: '30', style: { opacity: 5 } },
				{ type: 'circle', id: 'a', x: 0, y: 0, r: 30 },
			],
		});
		expect(scene.stage.width).toBe(1600);
		expect(scene.stage.height).toBe(300);
		const [first, second] = scene.objects;
		expect(first.x).toBe(SCENE_LIMITS.maxCoordinate);
		expect('style' in first && first.style.opacity).toBe(1);
		expect(first.id).not.toBe(second.id);
	});

	it('expands presets into frames and keeps explicit timing', () => {
		const scene = ok({
			objects: [
				{
					type: 'rect',
					x: 0,
					y: 0,
					width: 10,
					height: 10,
					animations: [
						{ effect: 'spin' },
						{ effect: 'bounce', amplitude: 100, duration: 500, iterations: 3 },
					],
				},
			],
		});
		const [spin, bounce] = scene.objects[0].animations;
		expect(spin.frames).toEqual([{ rotate: 0 }, { rotate: 360 }]);
		expect(spin.iterations).toBe(Infinity);
		expect(bounce.frames).toEqual([{ y: 0 }, { y: -100 }]);
		expect(bounce.duration).toBe(500);
		expect(bounce.iterations).toBe(3);
		expect(bounce.direction).toBe('alternate');
	});

	it('parses keyframes with offsets, easing, colors and "infinite"', () => {
		const scene = ok({
			objects: [
				{
					type: 'circle',
					x: 0,
					y: 0,
					r: 5,
					animations: [
						{
							frames: [
								{ offset: 0, x: 0, fill: '#f00' },
								{ offset: 0.5, x: 50, easing: 'ease-in' },
								{ offset: 1, x: 0, fill: 'rgb(0, 128, 255)' },
							],
							duration: 2000,
							iterations: 'infinite',
							direction: 'alternate',
						},
					],
				},
			],
		});
		const [animation] = scene.objects[0].animations;
		expect(animation.frames).toHaveLength(3);
		expect(animation.frames[1].easing).toBe('ease-in');
		expect(animation.iterations).toBe(Infinity);
		expect(animation.direction).toBe('alternate');
	});

	it('parses groups with a pivot and nested children', () => {
		const scene = ok({
			objects: [
				{
					type: 'group',
					x: 400,
					y: 225,
					pivot: { x: 400, y: 225 },
					children: [{ type: 'circle', x: 460, y: 225, r: 8 }],
					animations: [{ effect: 'spin' }],
				},
			],
		});
		const group = scene.objects[0];
		expect(group.type === 'group' && group.children).toHaveLength(1);
		expect(group.pivot).toEqual({ x: 400, y: 225 });
	});

	it('rejects what could be an attack or is simply wrong, naming the path', () => {
		expect(
			errors({
				stage: { background: 'url(http://evil/x.png)' },
				objects: [{ type: 'circle', x: 0, y: 0, r: 1 }],
			}),
		).toMatch(/stage\.background/);
		expect(
			errors({
				objects: [
					{ type: 'circle', x: 0, y: 0, r: 1, style: { fill: 'expression(alert(1))' } },
				],
			}),
		).toMatch(/style\.fill/);
		expect(errors({ objects: [{ type: 'script', x: 0, y: 0 }] })).toMatch(/objects\[0\]\.type/);
		expect(errors({ objects: [{ type: 'foreignObject', x: 0, y: 0 }] })).toMatch(
			/unknown object type/,
		);
		expect(
			errors({
				objects: [{ type: 'path', x: 0, y: 0, d: 'M0 0 L10 10 <script>alert(1)</script>' }],
			}),
		).toMatch(/SVG path data/);
		expect(
			errors({ objects: [{ type: 'path', x: 0, y: 0, d: 'M 0 0 L 9 9 onload=alert(1)' }] }),
		).toMatch(/SVG path data/);
		expect(errors({ objects: [{ type: 'circle', x: 0, y: 0 }] })).toMatch(/r: is required/);
		expect(
			errors({
				objects: [
					{
						type: 'rect',
						x: 0,
						y: 0,
						width: 5,
						height: 5,
						animations: [{ effect: 'teleport' }],
					},
				],
			}),
		).toMatch(/unknown preset/);
		expect(
			errors({
				objects: [{ type: 'rect', x: 0, y: 0, width: 5, height: 5, animations: [{ duration: 500 }] }],
			}),
		).toMatch(/needs "effect"/);
		// a preset together with keyframes is repaired in favour of the keyframes, like on the server
		const both = ok({
			objects: [{ type: 'rect', x: 0, y: 0, width: 5, height: 5, animations: [{ effect: 'spin', frames: [{ rotate: 0 }, { rotate: 90 }] }] }],
		});
		expect(both.objects[0].animations[0].frames).toEqual([{ rotate: 0 }, { rotate: 90 }]);
		expect(errors({ objects: [] })).toMatch(/non-empty/);
		expect(errors(null)).toMatch(/must be an object/);
		expect(errors('{"objects":[]}')).toMatch(/must be an object/);
	});

	it('keeps text as inert text and caps its length', () => {
		const scene = ok({
			objects: [
				{
					type: 'text',
					x: 0,
					y: 0,
					text: `<img src=x onerror=alert(1)>${'z'.repeat(200)}`,
				},
			],
		});
		const text = scene.objects[0];
		expect(text.type === 'text' && text.text.length).toBe(SCENE_LIMITS.maxTextLength);
	});

	it('enforces object, nesting and frame limits', () => {
		const many = Array.from({ length: SCENE_LIMITS.maxObjects + 1 }, () => ({
			type: 'circle',
			x: 0,
			y: 0,
			r: 1,
		}));
		expect(errors({ objects: many })).toMatch(/too many objects/);

		let nested: unknown = { type: 'circle', x: 0, y: 0, r: 1 };
		for (let i = 0; i < 8; i += 1) nested = { type: 'group', x: 0, y: 0, children: [nested] };
		expect(errors({ objects: [nested] })).toMatch(/nested too deeply/);

		const frames = Array.from({ length: SCENE_LIMITS.maxFrames + 1 }, () => ({ x: 1 }));
		expect(
			errors({ objects: [{ type: 'circle', x: 0, y: 0, r: 1, animations: [{ frames }] }] }),
		).toMatch(/too many frames/);
	});
});
