import { Component, computed, inject } from '@angular/core';
import { Router, RouterLink, RouterLinkActive } from '@angular/router';
import { AuthService } from '../../core/auth/auth.service';
import { ROLE_LABELS } from '../../core/auth/roles';
import { AuthModalMode, AuthModalService } from '../../features/auth/auth-modal.service';
import { AlertService } from '../../shared/ui/alert/alert.service';
import { WebRtcService } from '../../core/webrtc/webrtc.service';
import { AppearanceService } from '../../core/ui/appearance.service';
import { ChatLayoutService } from '../../features/chat/chat-layout.service';

/** Top bar: title, the profile icon and the login / registration / logout buttons. */
@Component({
	selector: 'app-header',
	imports: [RouterLink, RouterLinkActive],
	templateUrl: './header.html',
	styleUrl: './header.scss',
})
export class Header {
	protected readonly auth = inject(AuthService);
	private readonly authModal = inject(AuthModalService);
	private readonly alert = inject(AlertService);
	private readonly router = inject(Router);
	protected readonly realtime = inject(WebRtcService);
	protected readonly chatLayout = inject(ChatLayoutService);
	protected readonly appearance = inject(AppearanceService);

	/** Tooltip of the profile icon: who is signed in. */
	protected readonly profileTitle = computed(() => {
		const user = this.auth.currentUser();
		const role = this.auth.role();
		const name = user?.fullName || user?.username;
		return [name, role ? ROLE_LABELS[role] : null].filter(Boolean).join(' · ') || 'Профиль';
	});

	protected openAuth(mode: AuthModalMode, event: Event): void {
		// Do not let the click reach the document: it would drop the table row selection.
		event.stopPropagation();
		this.authModal.open(mode);
	}

	protected toggleDark(event: Event): void {
		event.stopPropagation();
		this.appearance.toggleMode(); // the same call the assistant makes for "switch to dark mode"
	}

	protected toggleChat(event: Event): void {
		event.stopPropagation(); // like the other header buttons: do not drop the table row selection
		this.chatLayout.toggle();
	}

	protected async logout(): Promise<void> {
		this.auth.logout();
		await this.router.navigate(['/login']);
		this.alert.info('Вы вышли из системы.');
	}
}
