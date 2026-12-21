import { inject, Injectable, signal } from '@angular/core';
import { AiApi } from '../../core/ai/ai-api.service';
import { PlaygroundResult } from '../../core/ai/ai.models';
import { parseScene } from './scene-parser';
import { Scene, SceneOrigin } from './scene.model';

/**
 * The playground's current scene. Scenes arrive from two places: the playground page itself and the chat
 * (`/idiot ...` answers with a scene event). Both go through parseScene here, so whatever the stage shows
 * was parsed in the browser first.
 *
 * Deliberately NOT stored anywhere (no localStorage, no server): the playground has no memory.
 */
@Injectable({ providedIn: 'root' })
export class PlaygroundService {
	private readonly api = inject(AiApi);

	readonly scene = signal<Scene | null>(null);
	readonly origin = signal<SceneOrigin | null>(null);
	/** Bumped on every push, so the stage restarts even when the same scene is pushed again. */
	readonly revision = signal(0);
	readonly error = signal<string | null>(null);
	readonly busy = signal(false);

	/** Full-screen overlay scene triggered by `/theme`. */
	readonly overlayScene = signal<Scene | null>(null);
	readonly overlayRevision = signal(0);
	private overlayTimer: ReturnType<typeof setTimeout> | null = null;

	/** Parses and shows a scene. Returns the parsed scene, or null (and sets `error`) if it is not acceptable. */
	push(raw: unknown, origin: SceneOrigin): Scene | null {
		const result = parseScene(raw);
		if (!result.ok) {
			this.error.set(`Сцена отклонена: ${result.errors.slice(0, 3).join('; ')}`);
			return null;
		}
		this.error.set(null);
		this.scene.set(result.scene);
		this.origin.set(origin);
		this.revision.update((value) => value + 1);
		return result.scene;
	}

	async generate(prompt: string): Promise<void> {
		if (this.busy()) return;
		this.busy.set(true);
		this.error.set(null);
		try {
			const result: PlaygroundResult = await this.api.generateScene(prompt);
			this.push(result.scene, {
				source: result.source,
				template: result.template,
				notes: result.notes,
			});
		} catch (error) {
			this.error.set(error instanceof Error ? error.message : 'Не удалось построить сцену.');
		} finally {
			this.busy.set(false);
		}
	}

	pushOverlay(raw: unknown): Scene | null {
		const result = parseScene(raw);
		if (!result.ok) {
			this.error.set(`Сцена отклонена: ${result.errors.slice(0, 3).join('; ')}`);
			return null;
		}
		if (this.overlayTimer) clearTimeout(this.overlayTimer);
		this.overlayTimer = null;
		this.error.set(null);
		this.overlayScene.set(result.scene);
		this.overlayRevision.update((value) => value + 1);
		if (result.scene.ttlMs && result.scene.ttlMs > 0) {
			this.overlayTimer = setTimeout(() => this.clearOverlay(), result.scene.ttlMs);
		}
		return result.scene;
	}

	clear(): void {
		this.scene.set(null);
		this.origin.set(null);
		this.error.set(null);
	}

	clearOverlay(): void {
		this.overlayScene.set(null);
	}
}
