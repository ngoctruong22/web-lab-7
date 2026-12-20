import {
	afterNextRender,
	ChangeDetectionStrategy,
	Component,
	computed,
	inject,
	signal,
	viewChild,
} from '@angular/core';
import { AiApi } from '../../../core/ai/ai-api.service';
import { PlaygroundInfo } from '../../../core/ai/ai.models';
import { PlaygroundService } from '../playground.service';
import { SceneView } from '../scene-view/scene-view';

const EXAMPLES = [
	'3 красных шара прыгают',
	'солнечная система с 5 планетами',
	'дождь',
	'сердце бьётся «Люблю»',
	'светофор',
	'волна из точек',
	'загрузка',
];

const SPEEDS = [0.25, 0.5, 1, 2, 3];

/**
 * Playground: the stage where scenes made by the model are drawn and animated. A scene arrives either
 * from the prompt box here or from the chat (`/idiot ...`). The playground keeps nothing between scenes
 * and the model it talks to has no memory either: every prompt starts from a clean slate.
 */
@Component({
	selector: 'app-playground-page',
	changeDetection: ChangeDetectionStrategy.OnPush,
	imports: [SceneView],
	templateUrl: './playground-page.html',
	styleUrl: './playground-page.scss',
})
export class PlaygroundPage {
	protected readonly playground = inject(PlaygroundService);
	private readonly api = inject(AiApi);

	protected readonly stage = viewChild(SceneView);
	protected readonly examples = EXAMPLES;
	protected readonly speeds = SPEEDS;
	protected readonly prompt = signal('');
	protected readonly speed = signal(1);
	protected readonly info = signal<PlaygroundInfo | null>(null);
	protected readonly manualJson = signal('');
	protected readonly copied = signal(false);

	/** The parsed scene as JSON (Infinity is written as "infinite", like the model writes it). */
	protected readonly sceneJson = computed(() => {
		const scene = this.playground.scene();
		return scene
			? JSON.stringify(
					scene,
					(_key, value) => (value === Number.POSITIVE_INFINITY ? 'infinite' : value),
					2,
				)
			: '';
	});

	protected readonly originText = computed(() => {
		const origin = this.playground.origin();
		if (!origin) return '';
		switch (origin.source) {
			case 'template':
				return `шаблон «${origin.template}»`;
			case 'scene':
				return 'сцена, написанная моделью';
			case 'fallback':
				return `запасной шаблон «${origin.template}» (модель не справилась)`;
			default:
				return 'вставлено вручную';
		}
	});

	constructor() {
		afterNextRender(() => {
			this.api
				.playgroundInfo()
				.then((info) => this.info.set(info))
				.catch(() => undefined);
		});
	}

	protected onPrompt(event: Event): void {
		this.prompt.set((event.target as HTMLInputElement).value);
	}

	protected async run(text: string = this.prompt()): Promise<void> {
		const prompt = text.trim();
		if (prompt === '' || this.playground.busy()) return;
		this.prompt.set(prompt);
		await this.playground.generate(prompt);
	}

	protected onSpeed(event: Event): void {
		this.speed.set(Number((event.target as HTMLSelectElement).value));
	}

	protected onManual(event: Event): void {
		this.manualJson.set((event.target as HTMLTextAreaElement).value);
	}

	protected showManual(): void {
		try {
			this.playground.push(JSON.parse(this.manualJson()), {
				source: 'manual',
				template: null,
				notes: [],
			});
		} catch {
			this.playground.error.set('Это не JSON.');
		}
	}

	protected async copyJson(): Promise<void> {
		try {
			await navigator.clipboard.writeText(this.sceneJson());
			this.copied.set(true);
			setTimeout(() => this.copied.set(false), 1500);
		} catch {
			// clipboard may be blocked; the text is selectable anyway
		}
	}
}
