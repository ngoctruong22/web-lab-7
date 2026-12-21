import { normalizeScene } from './scene.js';

export function buildOverlayTheme(prompt, fallbackScene, baseOutcome = null) {
	const ttlPatch = fallbackScene?.ttlMs !== undefined ? { ttlMs: fallbackScene.ttlMs } : {};
	const wrapped = normalizeScene({
		version: 1,
		...ttlPatch,
		title: fallbackScene?.title || 'Screen Overlay',
		stage: { width: 1000, height: 1000, background: '#0f172a' },
		objects: Array.isArray(fallbackScene?.objects) ? fallbackScene.objects : [],
	});
	return {
		scene: wrapped.ok ? wrapped.scene : fallbackScene,
		source: baseOutcome?.source ?? 'scene',
		template: baseOutcome?.template ?? null,
		notes: baseOutcome?.notes ?? [],
	};
}
