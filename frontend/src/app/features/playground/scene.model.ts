/**
 * The scene the playground draws, after parsing. Everything here is plain validated data: numbers are
 * finite and clamped, colors passed a whitelist, text is just text. The renderer never sees raw model output.
 */
export type ObjectType =
	'circle' | 'ellipse' | 'rect' | 'line' | 'polygon' | 'path' | 'text' | 'group';

export type Direction = 'normal' | 'reverse' | 'alternate' | 'alternate-reverse';
export type Easing = 'linear' | 'ease' | 'ease-in' | 'ease-out' | 'ease-in-out';
export type FillMode = 'none' | 'forwards' | 'backwards' | 'both';

/** One keyframe ("frame"): which properties have which value at `offset` (0..1) of the animation. */
export interface Frame {
	offset?: number;
	/** movement in px relative to the object's own position */
	x?: number;
	y?: number;
	/** degrees */
	rotate?: number;
	scale?: number;
	scaleX?: number;
	scaleY?: number;
	opacity?: number;
	fill?: string;
	stroke?: string;
	easing?: Easing;
}

export interface Animation {
	frames: Frame[];
	duration: number;
	delay: number;
	/** `Infinity` for "infinite" */
	iterations: number;
	direction: Direction;
	/** default easing between frames */
	easing: Easing;
	fill: FillMode;
}

export interface Style {
	fill: string;
	stroke: string;
	strokeWidth: number;
	opacity: number;
}

interface Base {
	id: string;
	x: number;
	y: number;
	pivot?: { x: number; y: number };
	animations: Animation[];
}

export interface CircleObject extends Base {
	type: 'circle';
	r: number;
	style: Style;
}
export interface EllipseObject extends Base {
	type: 'ellipse';
	rx: number;
	ry: number;
	style: Style;
}
export interface RectObject extends Base {
	type: 'rect';
	width: number;
	height: number;
	radius: number;
	style: Style;
}
export interface LineObject extends Base {
	type: 'line';
	x2: number;
	y2: number;
	style: Style;
}
export interface PolygonObject extends Base {
	type: 'polygon';
	points: [number, number][];
	style: Style;
}
export interface PathObject extends Base {
	type: 'path';
	d: string;
	style: Style;
}
export interface TextObject extends Base {
	type: 'text';
	text: string;
	fontSize: number;
	style: Style;
}
export interface GroupObject extends Base {
	type: 'group';
	children: SceneObject[];
}

export type SceneObject =
	| CircleObject
	| EllipseObject
	| RectObject
	| LineObject
	| PolygonObject
	| PathObject
	| TextObject
	| GroupObject;

export interface Scene {
	title: string;
	ttlMs?: number;
	stage: { width: number; height: number; background: string };
	objects: SceneObject[];
}

export type ParseResult = { ok: true; scene: Scene } | { ok: false; errors: string[] };

/** Where a scene came from, shown next to the stage. */
export interface SceneOrigin {
	source: 'template' | 'scene' | 'fallback' | 'manual';
	template: string | null;
	notes: string[];
}
