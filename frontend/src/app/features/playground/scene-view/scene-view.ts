import {
	ChangeDetectionStrategy,
	Component,
	effect,
	ElementRef,
	inject,
	input,
	OnDestroy,
	PLATFORM_ID,
	signal,
	viewChild,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { SceneRenderer } from '../scene-renderer';
import { Scene } from '../scene.model';

/**
 * Draws one scene. Used by the playground page (large, with controls from the page) and inside a chat
 * message (compact preview). `revision` restarts the animation when the same scene is pushed again.
 */
@Component({
	selector: 'app-scene-view',
	changeDetection: ChangeDetectionStrategy.OnPush,
	template: `
		<svg
			#stage
			class="stage"
			[class.compact]="compact()"
			role="img"
			[attr.aria-label]="scene()?.title ?? 'Пустая сцена'"
			xmlns="http://www.w3.org/2000/svg"
		></svg>
	`,
	styles: `
		:host {
			display: block;
			width: 100%;
			height: 100%;
		}
		.stage {
			display: block;
			width: 100%;
			height: 100%;
			max-width: none;
			border-radius: 8px;
			background: #0f172a;
		}
		.stage.compact {
			max-height: 200px;
		}
	`,
})
export class SceneView implements OnDestroy {
	readonly scene = input<Scene | null>(null);
	readonly revision = input(0);
	readonly compact = input(false);
	readonly cover = input(false);
	readonly speed = input(1);

	private readonly svg = viewChild.required<ElementRef<SVGSVGElement>>('stage');
	private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
	private readonly renderer = new SceneRenderer();
	private readonly resizeTick = signal(0);
	private observer: ResizeObserver | null = null;

	/** For the page's play/pause button. */
	readonly playing = signal(true);

	constructor() {
		effect(() => {
			const scene = this.scene();
			this.revision();
			this.resizeTick();
			const speed = this.speed();
			if (!this.isBrowser) return;
			const svg = this.svg().nativeElement;
			if (this.cover() && !this.observer && typeof ResizeObserver !== 'undefined') {
				this.observer = new ResizeObserver(() => this.resizeTick.update((v) => v + 1));
				this.observer.observe(svg);
			}
			if (!scene) {
				this.renderer.destroy();
				svg.setAttribute('viewBox', '0 0 800 450');
				return;
			}
			this.renderer.render(svg, scene, this.cover());
			this.renderer.setSpeed(speed);
			this.playing.set(true);
		});
		effect(() => {
			this.renderer.setSpeed(this.speed());
		});
	}

	play(): void {
		this.renderer.play();
		this.playing.set(true);
	}

	pause(): void {
		this.renderer.pause();
		this.playing.set(false);
	}

	toggle(): void {
		if (this.playing()) this.pause();
		else this.play();
	}

	restart(): void {
		this.renderer.restart();
		this.playing.set(true);
	}

	ngOnDestroy(): void {
		this.observer?.disconnect();
		this.renderer.destroy();
	}
}
