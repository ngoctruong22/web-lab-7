import { computed, effect, inject, Injectable, signal } from '@angular/core';
import { AiApi } from '../../core/ai/ai-api.service';
import { AuthService } from '../../core/auth/auth.service';
import { UiActionService } from '../../core/ui/ui-action.service';
import {
	AnswerStatus,
	ChatCommand,
	ChatEvent,
	Conversation,
	ConversationSummary,
	SourceItem,
	StoredMessage,
} from '../../core/ai/ai.models';
import { PlaygroundService } from '../playground/playground.service';
import { Scene } from '../playground/scene.model';

export interface ToolStep {
	id: string;
	name: string;
	state: 'running' | 'ok' | 'error';
	summary: string;
}

export interface ChatMessageView {
	key: string;
	role: 'user' | 'assistant';
	content: string;
	/** the answer is still being written */
	pending: boolean;
	error: boolean;
	tools: ToolStep[];
	sources: SourceItem[];
	sourcesKind: 'cited' | 'retrieved' | null;
	ragStatus: AnswerStatus | null;
	missing: string | null;
	scene: Scene | null;
	/** the playground stays out of the memory: such an exchange is shown but never stored */
	ephemeral: boolean;
}

const DEFAULT_AGENT = 'Stupid';
let keyCounter = 0;

const blank = (role: 'user' | 'assistant', content = ''): ChatMessageView => ({
	key: `m${(keyCounter += 1)}`,
	role,
	content,
	pending: false,
	error: false,
	tools: [],
	sources: [],
	sourcesKind: null,
	ragStatus: null,
	missing: null,
	scene: null,
	ephemeral: false,
});

function fromStored(message: StoredMessage): ChatMessageView {
	const view = blank(message.role, message.content);
	view.key = message.id;
	view.sources = message.sources ?? [];
	view.sourcesKind = view.sources.length > 0 ? (message.meta?.rag ? 'cited' : 'retrieved') : null;
	view.ragStatus = message.meta?.rag?.status ?? null;
	view.missing = message.meta?.rag?.missing ?? null;
	view.tools = (message.meta?.tools ?? []).map((tool, index) => ({
		id: `${message.id}-${index}`,
		name: tool.name,
		state: tool.ok ? 'ok' : 'error',
		summary: '',
	}));
	return view;
}

/**
 * State of the chat with the assistant. Lives in a root service, not in the sidebar component, so closing
 * the sidebar neither loses the conversation nor cuts an answer that is being streamed.
 *
 * What is remembered is decided on the server (see assistant-service.js): ordinary questions and answers
 * are stored per user and are the context of the next prompt; playground (`/idiot`) and service commands
 * are not. This class just reloads what the server kept.
 */
@Injectable({ providedIn: 'root' })
export class ChatService {
	private readonly api = inject(AiApi);
	private readonly playground = inject(PlaygroundService);
	private readonly auth = inject(AuthService);
	private readonly uiActions = inject(UiActionService);

	readonly agentName = signal(DEFAULT_AGENT);
	readonly messages = signal<ChatMessageView[]>([]);
	readonly conversationId = signal<string | null>(null);
	readonly conversations = signal<ConversationSummary[]>([]);
	readonly commands = signal<ChatCommand[]>([]);
	readonly status = signal('');
	readonly streaming = signal(false);
	readonly loadingHistory = signal(false);
	readonly canSend = computed(() => !this.streaming());

	private controller: AbortController | null = null;
	private loaded = false;
	private owner: string | number | null | undefined = undefined;

	constructor() {
		// A conversation belongs to one user. Logging out (or in as somebody else) in the same tab must not
		// leave the previous user's messages on screen or in memory.
		effect(() => {
			const id = this.auth.currentUser()?.id ?? null;
			if (this.owner !== undefined && id !== this.owner) this.reset();
			this.owner = id;
		});
	}

	private reset(): void {
		this.controller?.abort();
		this.controller = null;
		this.loaded = false;
		this.streaming.set(false);
		this.status.set('');
		this.messages.set([]);
		this.conversationId.set(null);
		this.conversations.set([]);
	}

	/** First open of the sidebar: commands for the "/" menu and the most recent conversation. */
	async ensureLoaded(): Promise<void> {
		if (this.loaded) return;
		this.loaded = true;
		this.loadingHistory.set(true);
		try {
			const [commands, conversations] = await Promise.all([
				this.api.commands().catch(() => null),
				this.api.conversations().catch(() => null),
			]);
			if (commands) {
				this.commands.set(commands.commands);
				this.agentName.set(commands.agent || DEFAULT_AGENT);
			}
			if (conversations) {
				this.conversations.set(conversations.conversations);
				const latest = conversations.conversations.find((item) => item.messageCount > 0);
				if (latest && this.conversationId() === null && this.messages().length === 0) {
					await this.open(latest.id);
				}
			}
		} finally {
			this.loadingHistory.set(false);
		}
	}

	async refreshConversations(): Promise<void> {
		try {
			this.conversations.set((await this.api.conversations()).conversations);
		} catch {
			// the list is a convenience; keep the old one
		}
	}

	async open(id: string): Promise<void> {
		this.stop();
		this.loadingHistory.set(true);
		try {
			const { conversation }: { conversation: Conversation } =
				await this.api.conversation(id);
			this.conversationId.set(conversation.id);
			this.messages.set(conversation.messages.map(fromStored));
		} catch {
			this.loaded = true;
		} finally {
			this.loadingHistory.set(false);
		}
	}

	newChat(): void {
		this.stop();
		this.conversationId.set(null);
		this.messages.set([]);
		this.status.set('');
	}

	async remove(id: string): Promise<void> {
		await this.api.deleteConversation(id).catch(() => undefined);
		if (this.conversationId() === id) this.newChat();
		await this.refreshConversations();
	}

	stop(): void {
		this.controller?.abort();
		this.controller = null;
		if (this.streaming()) {
			this.streaming.set(false);
			this.status.set('');
			this.patchPending((message) => ({ ...message, pending: false }));
		}
	}

	async send(text: string): Promise<void> {
		const trimmed = text.trim();
		if (trimmed === '' || this.streaming()) return;

		const user = blank('user', trimmed);
		const answer = { ...blank('assistant'), pending: true };
		this.messages.update((list) => [...list, user, answer]);
		this.streaming.set(true);
		this.status.set('');

		const controller = new AbortController();
		this.controller = controller;
		try {
			await this.api.chat(
				trimmed,
				this.conversationId(),
				(event) => this.onEvent(answer.key, event),
				controller.signal,
				{ ...this.uiActions.snapshot() },
			);
		} catch (error) {
			if (!controller.signal.aborted) {
				const message =
					error instanceof Error ? error.message : 'Не удалось получить ответ.';
				this.patch(answer.key, (current) => ({
					...current,
					error: true,
					content: current.content || message,
				}));
			}
		} finally {
			if (this.controller === controller) this.controller = null;
			this.streaming.set(false);
			this.status.set('');
			this.patch(answer.key, (current) => ({ ...current, pending: false }));
		}
	}

	private onEvent(key: string, event: ChatEvent): void {
		switch (event.type) {
			case 'meta':
				if (event.conversationId && event.persist)
					this.conversationId.set(event.conversationId);
				if (!event.persist) this.patch(key, (message) => ({ ...message, ephemeral: true }));
				break;
			case 'status':
				this.status.set(event.text);
				break;
			case 'tool.start':
				this.patch(key, (message) => ({
					...message,
					tools: [
						...message.tools,
						{ id: event.id, name: event.name, state: 'running', summary: '' },
					],
				}));
				break;
			case 'tool.end':
				this.patch(key, (message) => ({
					...message,
					tools: message.tools.map((tool) =>
						tool.id === event.id
							? { ...tool, state: event.ok ? 'ok' : 'error', summary: event.summary }
							: tool,
					),
				}));
				break;
			case 'delta':
				this.status.set('');
				this.patch(key, (message) => ({
					...message,
					content: message.content + event.text,
				}));
				break;
			case 'retract':
				this.patch(key, (message) => ({ ...message, content: '' }));
				break;
			case 'sources':
				this.patch(key, (message) => ({
					...message,
					sources: event.items,
					sourcesKind: event.kind,
				}));
				break;
			case 'playground': {
				const scene = event.overlay
					? this.playground.pushOverlay(event.scene)
					: this.playground.push(event.scene, {
							source: event.source as 'template' | 'scene' | 'fallback',
							template: event.template,
							notes: event.notes,
						});
				if (!event.overlay) this.patch(key, (message) => ({ ...message, scene }));
				break;
			}
			case 'theme.clear':
				this.playground.clearOverlay();
				break;
			case 'ui': {
				const result = this.uiActions.run(event.action, event.args);
				if (!result.ok) {
					// refused by the browser's own allow-list: show it like a failed step instead of pretending it worked
					this.patch(key, (message) => ({
						...message,
						tools: [...message.tools, { id: `ui-${message.tools.length}`, name: `ui ${event.action}`, state: 'error', summary: result.message ?? 'refused' }],
					}));
				}
				break;
			}
			case 'cleared':
				this.messages.update((list) => list.filter((message) => message.key === key));
				break;
			case 'done':
				if (event.saved) void this.refreshConversations();
				break;
			case 'error':
				this.patch(key, (message) => ({
					...message,
					error: true,
					content: message.content || event.message,
				}));
				break;
			default:
		}
	}

	private patch(key: string, change: (message: ChatMessageView) => ChatMessageView): void {
		this.messages.update((list) =>
			list.map((message) => (message.key === key ? change(message) : message)),
		);
	}

	private patchPending(change: (message: ChatMessageView) => ChatMessageView): void {
		this.messages.update((list) =>
			list.map((message) => (message.pending ? change(message) : message)),
		);
	}
}
