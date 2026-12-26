import { afterNextRender, Component, HostListener, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
	NavigationCancel,
	NavigationEnd,
	NavigationError,
	NavigationSkipped,
	NavigationStart,
	Router,
	RouterOutlet,
} from '@angular/router';
import { AuthService } from './core/auth/auth.service';
import { SESSION_EXPIRED_MESSAGE } from './core/http/api-error';
import { AuthModal } from './features/auth/auth-modal/auth-modal';
import { Header } from './layout/header/header';
import { AlertContainer } from './shared/ui/alert/alert-container';
import { AlertService } from './shared/ui/alert/alert.service';
import { LoadingService } from './shared/ui/loading/loading.service';
import { FallingEffect } from './theme/falling-effect/falling-effect';
import { ThemeFrame } from './theme/theme-frame/theme-frame';
import { WelcomePigeon } from './theme/welcome-pigeon/welcome-pigeon';
import { WebRtcService } from './core/webrtc/webrtc.service';
import { AppearanceService } from './core/ui/appearance.service';
import { ChatLayoutService } from './features/chat/chat-layout.service';
import { ChatSidebar } from './features/chat/chat-sidebar/chat-sidebar';
import { PlaygroundService } from './features/playground/playground.service';
import { SceneView } from './features/playground/scene-view/scene-view';

/** Application shell: themed page frame, header, the routed screen and the global overlays. */
@Component({
	selector: 'app-root',
	imports: [
		RouterOutlet,
		Header,
		ThemeFrame,
		FallingEffect,
		AuthModal,
		AlertContainer,
		WelcomePigeon,
		ChatSidebar,
		SceneView,
	],
	templateUrl: './app.html',
	styleUrl: './app.scss',
})
export class App {
	private readonly router = inject(Router);
	private readonly alert = inject(AlertService);
	protected readonly loading = inject(LoadingService);
	protected readonly auth = inject(AuthService);
	protected readonly layout = inject(ChatLayoutService);
	private readonly appearance = inject(AppearanceService);
	protected readonly playground = inject(PlaygroundService);
	private readonly realtime = inject(WebRtcService);

	/** Ctrl+Alt+B shows/hides the chat, the shortcut VS Code uses for its secondary side bar. */
	@HostListener('document:keydown', ['$event'])
	protected onKeydown(event: KeyboardEvent): void {
		if (
			(event.ctrlKey || event.metaKey) &&
			event.altKey &&
			event.code === 'KeyB' &&
			this.auth.isLoggedIn()
		) {
			event.preventDefault();
			this.layout.toggle();
		}
	}

	constructor() {
		// the saved width / open state is read in the browser only: the server always renders the chat closed
		afterNextRender(() => {
			this.layout.init();
			this.appearance.init();
		});

		// Loading state: a navigation is "loading" while its resolvers fetch data. The first
		// navigation (id 1) is skipped: it is the page the server already rendered.
		const tracked = new Set<number>();
		this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
			if (event instanceof NavigationStart && event.id !== 1) {
				tracked.add(event.id);
				this.loading.show();
			} else if (
				(event instanceof NavigationEnd ||
					event instanceof NavigationCancel ||
					event instanceof NavigationError ||
					event instanceof NavigationSkipped) &&
				tracked.delete(event.id)
			) {
				this.loading.hide();
			}
		});

		// The refresh token no longer works: back to the login page, then return here.
		this.auth.sessionExpired$.pipe(takeUntilDestroyed()).subscribe(() => {
			this.alert.info(SESSION_EXPIRED_MESSAGE);
			this.router.navigate(['/login'], { queryParams: { redirect: this.router.url } });
		});
	}
}
