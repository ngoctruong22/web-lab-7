import { isPlatformBrowser } from '@angular/common';
import {
	ChangeDetectionStrategy,
	Component,
	computed,
	effect,
	ElementRef,
	inject,
	OnDestroy,
	PLATFORM_ID,
	signal,
	viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { ChatCommand } from '../../../core/ai/ai.models';
import { rafThrottle } from '../../../core/util/throttle';
import { SceneView } from '../../playground/scene-view/scene-view';
import { SourceList } from '../../rag/source-list/source-list';
import { CHAT_DEFAULT_WIDTH, ChatLayoutService } from '../chat-layout.service';
import { ChatService } from '../chat.service';

const KEYBOARD_STEP = 16;
const MAX_INPUT_HEIGHT = 160;

/**
 * The chat panel on the right of the window (like the Chat view of VS Code): header with the actions,
 * the conversation, the input with the "/" command menu, and a drag handle on its left edge.
 */
@Component({
	selector: 'app-chat-sidebar',
	changeDetection: ChangeDetectionStrategy.OnPush,
	imports: [RouterLink, SceneView, SourceList],
	templateUrl: './chat-sidebar.html',
	styleUrl: './chat-sidebar.scss',
})
export class ChatSidebar implements OnDestroy {
	protected readonly layout = inject(ChatLayoutService);
	protected readonly chat = inject(ChatService);
	private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

	protected readonly draft = signal('');
	protected readonly historyOpen = signal(false);
	protected readonly highlighted = signal(0);
	protected readonly menuDismissed = signal(false);

	private readonly list = viewChild<ElementRef<HTMLElement>>('list');
	private readonly field = viewChild<ElementRef<HTMLTextAreaElement>>('field');

	/** Commands matching what has been typed after the slash; only while the first word is being typed. */
	protected readonly suggestions = computed<ChatCommand[]>(() => {
		const match = /^\s*[/\\]([a-zA-Z-]*)$/.exec(this.draft());
		if (!match || this.menuDismissed()) return [];
		const prefix = match[1].toLowerCase();
		return this.chat.commands().filter((command) => command.name.startsWith(prefix));
	});

	protected readonly placeholder = computed(
		() => `Спросите ${this.chat.agentName()} или введите / для команд`,
	);

	// ---- drag to resize ---------------------------------------------------------------------------
	private dragging = false;
	private dragStartX = 0;
	private dragStartWidth = 0;
	private liveWidth = 0;
	/** At most one DOM write per frame, however many pointermove events the mouse produces. */
	private readonly applyLiveWidth = rafThrottle((width: number) => {
		this.liveWidth = this.layout.setLiveWidth(width);
	});

	constructor() {
		effect(() => {
			if (this.layout.open()) {
				void this.chat.ensureLoaded();
			} else {
				this.historyOpen.set(false);
			}
		});

		// keep the newest message in view while an answer streams in
		effect(() => {
			this.chat.messages();
			if (!this.isBrowser) return;
			const element = this.list()?.nativeElement;
			if (!element) return;
			const nearBottom =
				element.scrollHeight - element.scrollTop - element.clientHeight < 120;
			if (nearBottom || this.chat.streaming())
				queueMicrotask(() => (element.scrollTop = element.scrollHeight));
		});
	}

	ngOnDestroy(): void {
		this.applyLiveWidth.cancel();
	}

	// ---- composer ---------------------------------------------------------------------------------
	protected onInput(event: Event): void {
		const field = event.target as HTMLTextAreaElement;
		this.draft.set(field.value);
		this.highlighted.set(0);
		this.menuDismissed.set(false);
		field.style.height = 'auto';
		field.style.height = `${Math.min(field.scrollHeight, MAX_INPUT_HEIGHT)}px`;
	}

	protected onKeydown(event: KeyboardEvent): void {
		const menu = this.suggestions();
		if (menu.length > 0) {
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				const step = event.key === 'ArrowDown' ? 1 : -1;
				this.highlighted.set((this.highlighted() + step + menu.length) % menu.length);
				return;
			}
			if (
				event.key === 'Tab' ||
				(event.key === 'Enter' && !event.shiftKey && !event.isComposing)
			) {
				const chosen = menu[this.highlighted()] ?? menu[0];
				const typed = this.draft()
					.trim()
					.replace(/^[/\\]/, '')
					.toLowerCase();
				// Enter on an already complete command without arguments just sends it
				if (event.key === 'Enter' && typed === chosen.name && !chosen.needsArgs) {
					event.preventDefault();
					void this.submit();
					return;
				}
				event.preventDefault();
				this.pick(chosen);
				return;
			}
			if (event.key === 'Escape') {
				event.preventDefault();
				this.menuDismissed.set(true);
				return;
			}
		}
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			void this.submit();
		}
	}

	protected pick(command: ChatCommand): void {
		this.setDraft(`/${command.name}${command.needsArgs ? ' ' : ''}`);
		this.field()?.nativeElement.focus();
	}

	protected async submit(): Promise<void> {
		const text = this.draft().trim();
		if (text === '' || this.chat.streaming()) return;
		this.setDraft('');
		await this.chat.send(text);
	}

	private setDraft(value: string): void {
		this.draft.set(value);
		this.highlighted.set(0);
		const field = this.field()?.nativeElement;
		if (field) {
			field.value = value;
			field.style.height = 'auto';
		}
	}

	protected useCommand(example: string): void {
		this.setDraft(example);
		this.field()?.nativeElement.focus();
	}

	// ---- history ----------------------------------------------------------------------------------
	protected toggleHistory(): void {
		this.historyOpen.update((value) => !value);
		if (this.historyOpen()) void this.chat.refreshConversations();
	}

	protected async openConversation(id: string): Promise<void> {
		this.historyOpen.set(false);
		await this.chat.open(id);
	}

	protected newChat(): void {
		this.historyOpen.set(false);
		this.chat.newChat();
		this.field()?.nativeElement.focus();
	}

	protected formatDate(iso: string): string {
		const date = new Date(iso);
		return Number.isNaN(date.getTime())
			? ''
			: date.toLocaleString('ru-RU', {
					day: 'numeric',
					month: 'short',
					hour: '2-digit',
					minute: '2-digit',
				});
	}

	protected statusLabel(status: string | null): string {
		switch (status) {
			case 'full':
				return 'подтверждено перепиской';
			case 'partial':
				return 'подтверждено частично';
			case 'none':
				return 'нет подтверждения';
			case 'unverified':
				return 'не проверено';
			default:
				return '';
		}
	}

	// ---- resize handle ----------------------------------------------------------------------------
	protected onHandleDown(event: PointerEvent): void {
		if (event.button !== 0 || this.layout.isMobile() || this.layout.maximized()) return;
		event.preventDefault();
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
		this.dragging = true;
		this.dragStartX = event.clientX;
		this.dragStartWidth = this.layout.effectiveWidth();
		this.liveWidth = this.dragStartWidth;
		this.layout.beginResize();
	}

	protected onHandleMove(event: PointerEvent): void {
		if (!this.dragging) return;
		// the chat is on the right: moving the pointer left makes it wider
		this.applyLiveWidth(this.dragStartWidth + (this.dragStartX - event.clientX));
	}

	protected onHandleUp(event: PointerEvent): void {
		if (!this.dragging) return;
		this.dragging = false;
		const handle = event.currentTarget as HTMLElement;
		if (handle.hasPointerCapture(event.pointerId))
			handle.releasePointerCapture(event.pointerId);
		this.applyLiveWidth.flush();
		this.layout.endResize(this.liveWidth);
	}

	protected onHandleKey(event: KeyboardEvent): void {
		const width = this.layout.effectiveWidth();
		if (event.key === 'ArrowLeft') this.layout.commitWidth(width + KEYBOARD_STEP);
		else if (event.key === 'ArrowRight') this.layout.commitWidth(width - KEYBOARD_STEP);
		else if (event.key === 'Home') this.layout.commitWidth(CHAT_DEFAULT_WIDTH);
		else return;
		event.preventDefault();
	}
}
