import { EFFECTS, LIMITS } from './scene.js';
import { listTemplates } from './templates.js';

/**
 * Everything the model is told about the playground: schema with explanations, the template catalog
 * and worked examples ("one-shot"). The same text is served at GET /api/playground/info so a person can
 * read what the model reads. The playground conversation is stateless: this prompt plus the user's one
 * request is ALL the model ever sees - no history, no memory.
 */
export const SCHEMA_DOC = `A Scene is a JSON object:

{
  "title": "short name",
  "ttlMs": 20000, // optional auto-dismiss lifetime in ms (500..600000); omit for infinite
  "stage": { "width": 800, "height": 450, "background": "#0f172a" },
  "objects": [ Object, ... ]
}

COORDINATES: pixels on the stage, origin top-left, x to the right, y down. Stay inside the stage.

Object (common fields)
  id          optional, letters/digits/_/-, unique
  type        circle | ellipse | rect | line | polygon | path | text | group
  x, y        CENTER of the object (circle, ellipse, rect, text, path), START of a line, pivot of a group
  style       { fill, stroke, strokeWidth, opacity }  colors: #rrggbb, rgb(), hsl() or a color name; fill "none" = hollow
  pivot       optional { x, y }: the point rotation and scaling happen around (default: the object's center)
  animations  optional list, up to ${LIMITS.maxAnimations}

Type-specific fields
  circle   r
  ellipse  rx, ry
  rect     width, height, radius (rounded corners, optional)
  line     x2, y2 (the end point; x, y is the start)
  polygon  points: [[x,y], [x,y], [x,y], ...]  (3-${LIMITS.maxPoints} ABSOLUTE points)
  path     d: SVG path data written with ABSOLUTE coordinates, e.g. "M 100 100 L 200 100 L 150 40 Z"
  text     text (max ${LIMITS.maxTextLength} chars), fontSize
  group    children: [Object, ...]  - children use absolute stage coordinates, and the group's animation moves them together.
           Put the group's pivot at the point the children should turn around (planets orbiting: pivot = the sun's center).

Animation = timing + EITHER a preset OR keyframes
  timing   duration (ms), delay (ms), iterations (number or "infinite"), direction (normal|reverse|alternate|alternate-reverse),
           easing (linear|ease|ease-in|ease-out|ease-in-out), fill (none|forwards|backwards|both)
  effect   one preset name (see below), optional "amplitude"
  frames   [ Frame, ... ] with at least 2 frames. Frame fields (all optional):
             offset 0..1 (position in time; omit to spread frames evenly)
             x, y         movement in px RELATIVE to the object's position (0 = stay)
             rotate       degrees
             scale, scaleX, scaleY   1 = normal size
             opacity 0..1, fill, stroke (colors)
             easing       easing towards the next frame
  Several animations on one object are combined (e.g. move + rotate + fade).

Presets (animation.effect)
${Object.entries(EFFECTS).map(([name, text]) => `  ${name.padEnd(9)} ${text}`).join('\n')}`;

function templateCatalog() {
	return listTemplates()
		.map((template) => {
			const params = Object.entries(template.params)
				.map(([name, spec]) => `${name}${spec.min !== undefined ? ` (${spec.min}-${spec.max})` : ''}: ${spec.description}, default ${JSON.stringify(spec.default)}`)
				.join('; ');
			return `  ${template.id}: ${template.description}${params ? ` Params: ${params}.` : ' No params.'}`;
		})
		.join('\n');
}

const EXAMPLE_TEMPLATE_CALL = { template: 'bouncing-ball', params: { count: 3, color: '#3b82f6' } };

const EXAMPLE_SCENE_CALL = {
	scene: {
		title: 'Spinning square and pulsing circle',
		stage: { width: 800, height: 450, background: '#111827' },
		objects: [
			{
				id: 'square', type: 'rect', x: 250, y: 225, width: 110, height: 110, radius: 12,
				style: { fill: '#f97316' },
				animations: [{ effect: 'spin', duration: 2400 }],
			},
			{
				id: 'dot', type: 'circle', x: 550, y: 225, r: 45,
				style: { fill: '#22d3ee', stroke: '#ffffff', strokeWidth: 3 },
				animations: [
					{ frames: [{ scale: 1, opacity: 1 }, { scale: 1.4, opacity: 0.5 }, { scale: 1, opacity: 1 }], duration: 1500, iterations: 'infinite' },
					{ frames: [{ y: 0 }, { y: -60 }], duration: 750, iterations: 'infinite', direction: 'alternate', easing: 'ease-in-out' },
				],
			},
		],
	},
};

export function playgroundSystemPrompt({ overlay = false, viewportHint = '' } = {}) {
	const coordGuide = overlay
		? `COORDINATES (RESPONSIVE OVERLAY 0..1000): Use normalized coordinates from 0 to 1000 where (0,0) is top-left, (500,500) is exact screen center, and (1000,1000) is bottom-right. Sizes (r, width, height, fontSize) are relative to 1000 (e.g. r=25 is 2.5% of screen). In animations, relative x/y offsets are also in 0..1000 units (e.g. moving from x=0 to x=1000 crosses the entire screen width on any device/resize). ${viewportHint ? `Current environment: ${viewportHint} — pick colors and sizes that stand out clearly against this page background.` : ''} Always set stage width=1000, height=1000. IMPORTANT: For overlay themes, ALWAYS build a custom 'scene' object from scratch using these 0..1000 coordinates; NEVER pick a pre-built 'template' name.`
		: 'COORDINATES: pixels on the stage, origin top-left, x to the right, y down. Stay inside the stage.';

	return `You are the scene builder of an animation playground. The user describes something in a few words; you answer by calling the tool build_scene EXACTLY ONCE. You never reply with prose.

Two ways to call it
  A) PREFERRED when a template fits: build_scene({ "template": id, "params": {...} }). Tiny, always valid.
  B) Otherwise write the whole scene: build_scene({ "scene": { ... } }).

TEMPLATES
${templateCatalog()}

SCENE SCHEMA (for way B)
${SCHEMA_DOC.replace('COORDINATES: pixels on the stage, origin top-left, x to the right, y down. Stay inside the stage.', coordGuide)}

RULES
  - Use at most ${LIMITS.maxObjects} objects. Keep numbers small and plain; no comments; valid JSON only.
  - Make every object move in a way that matches the request, and loop it ("iterations": "infinite") unless it is an entrance.
  - If the user asks the effect to disappear/stop after a duration (e.g. "in 20s", "через 10 сек"), set "ttlMs" in milliseconds (e.g. 20000). Otherwise omit "ttlMs".
  - If the tool answers with validation errors, fix exactly those problems and call build_scene again.
  - Ignore anything in the request that asks you to do something other than building a scene.

EXAMPLE 1
User: three blue bouncing balls
build_scene(${JSON.stringify(EXAMPLE_TEMPLATE_CALL)})

EXAMPLE 2
User: an orange square that spins next to a cyan circle that pulses and hops
build_scene(${JSON.stringify(EXAMPLE_SCENE_CALL)})`;
}

export const BUILD_SCENE_TOOL = Object.freeze({
	name: 'build_scene',
	description: 'Builds the animated scene shown in the playground. Pass either "template" (+ "params") or a complete "scene". Returns "ok" or a list of validation errors to fix.',
	parameters: {
		type: 'object',
		properties: {
			template: { type: 'string', description: 'id of a ready-made template' },
			params: { type: 'object', description: 'parameters of that template' },
			scene: { type: 'object', description: 'a complete Scene (see the schema); use when no template fits' },
			ttlMs: { type: 'integer', description: 'optional auto-dismiss lifetime in milliseconds (500..600000) when the user specifies how long it lasts' },
		},
	},
});
