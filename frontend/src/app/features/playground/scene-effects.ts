import { Animation, Frame } from './scene.model';

/**
 * Presets (`"effect": "bounce"`): short names the model can use instead of writing keyframes. Each one
 * expands into ordinary frames + default timing, so the renderer only knows one kind of animation.
 * Keep in sync with EFFECTS in node-backend/src/ai/playground/scene.js (that list is what the model is told).
 */
interface Preset {
	amplitude: number;
	build: (amplitude: number) => Frame[];
	timing: Partial<Omit<Animation, 'frames'>>;
}

const FOREVER = Number.POSITIVE_INFINITY;

export const EFFECT_PRESETS: Record<string, Preset> = {
	spin: {
		amplitude: 360,
		build: () => [{ rotate: 0 }, { rotate: 360 }],
		timing: { duration: 2000, iterations: FOREVER, easing: 'linear' },
	},
	pulse: {
		amplitude: 0.2,
		build: (amp) => [{ scale: 1 }, { scale: 1 + amp }, { scale: 1 }],
		timing: { duration: 1200, iterations: FOREVER, easing: 'ease-in-out' },
	},
	bounce: {
		amplitude: 60,
		build: (amp) => [{ y: 0 }, { y: -amp }],
		timing: { duration: 700, iterations: FOREVER, direction: 'alternate', easing: 'ease-out' },
	},
	float: {
		amplitude: 12,
		build: (amp) => [{ y: -amp }, { y: amp }],
		timing: {
			duration: 3000,
			iterations: FOREVER,
			direction: 'alternate',
			easing: 'ease-in-out',
		},
	},
	shake: {
		amplitude: 8,
		build: (amp) => [{ x: 0 }, { x: -amp }, { x: amp }, { x: -amp }, { x: amp }, { x: 0 }],
		timing: { duration: 500, iterations: FOREVER, easing: 'linear' },
	},
	wobble: {
		amplitude: 12,
		build: (amp) => [{ rotate: -amp }, { rotate: amp }],
		timing: {
			duration: 1200,
			iterations: FOREVER,
			direction: 'alternate',
			easing: 'ease-in-out',
		},
	},
	blink: {
		amplitude: 0,
		build: () => [{ opacity: 1 }, { opacity: 0.1 }],
		timing: {
			duration: 900,
			iterations: FOREVER,
			direction: 'alternate',
			easing: 'ease-in-out',
		},
	},
	'fade-in': {
		amplitude: 0,
		build: () => [{ opacity: 0 }, { opacity: 1 }],
		timing: { duration: 800, iterations: 1, easing: 'ease-out' },
	},
	'fade-out': {
		amplitude: 0,
		build: () => [{ opacity: 1 }, { opacity: 0 }],
		timing: { duration: 800, iterations: 1, easing: 'ease-in' },
	},
	'slide-in': {
		amplitude: 200,
		build: (amp) => [
			{ x: -amp, opacity: 0 },
			{ x: 0, opacity: 1 },
		],
		timing: { duration: 800, iterations: 1, easing: 'ease-out' },
	},
	'zoom-in': {
		amplitude: 0,
		build: () => [{ scale: 0 }, { scale: 1 }],
		timing: { duration: 600, iterations: 1, easing: 'ease-out' },
	},
};

export function isEffectName(name: unknown): name is string {
	return typeof name === 'string' && Object.hasOwn(EFFECT_PRESETS, name);
}

export function expandEffect(
	name: string,
	amplitude: number | undefined,
	overrides: Partial<Omit<Animation, 'frames'>>,
): Animation {
	const preset = EFFECT_PRESETS[name];
	return {
		frames: preset.build(amplitude ?? preset.amplitude),
		duration: 1000,
		delay: 0,
		iterations: 1,
		direction: 'normal',
		easing: 'ease-in-out',
		fill: 'both',
		...preset.timing,
		...overrides,
	};
}
