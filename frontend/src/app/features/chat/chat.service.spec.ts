import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthService } from '../../core/auth/auth.service';
import { UiActionService } from '../../core/ui/ui-action.service';
import { AiApi } from '../../core/ai/ai-api.service';
import { ChatEvent, SourceItem } from '../../core/ai/ai.models';
import { PlaygroundService } from '../playground/playground.service';
import { ChatService } from './chat.service';

const source: SourceItem = {
	messageId: '1004',
	quote: 'Цена 9500 руб.',
	quoteVerified: true,
	author: 'Иван',
	authorId: '101',
	date: '2025-03-14T18:22:00.000Z',
	text: 'Продам велосипед. Цена 9500 руб.',
	replyToId: null,
	chunkId: 'c_1',
	score: 0.7,
};

describe('ChatService', () => {
	let service: ChatService;
	let playground: PlaygroundService;
	const currentUser = signal<{ id: number } | null>({ id: 1 });
	const uiActions = {
		run: vi.fn((_action: string, _args: Record<string, unknown>) => ({ ok: true }) as { ok: boolean; message?: string }),
		snapshot: vi.fn(() => ({ mode: 'light', fontScale: 100, background: null, header: null, accent: null, chatOpen: true, chatWidth: 420, path: '/rag' })),
	};
	let script: (onEvent: (event: ChatEvent) => void) => Promise<void> | void;
	const api = {
		commands: vi.fn(),
		conversations: vi.fn(),
		conversation: vi.fn(),
		deleteConversation: vi.fn(),
		chat: vi.fn(
			async (
				_text: string,
				_id: string | null,
				onEvent: (event: ChatEvent) => void,
				_signal?: AbortSignal,
				_uiState?: Record<string, unknown>,
			) => script(onEvent),
		),
		generateScene: vi.fn(),
	};

	beforeEach(() => {
		Object.values(api).forEach((mock) => mock.mockClear());
		api.commands.mockResolvedValue({
			agent: 'Stupid',
			commands: [
				{ name: 'idiot', usage: '/idiot <описание>', description: 'd', needsArgs: true },
			],
		});
		api.conversations.mockResolvedValue({ conversations: [] });
		currentUser.set({ id: 1 });
		uiActions.run.mockClear().mockReturnValue({ ok: true });
		TestBed.configureTestingModule({
			providers: [
				{ provide: AiApi, useValue: api },
				{ provide: AuthService, useValue: { currentUser } },
				{ provide: UiActionService, useValue: uiActions },
			],
		});
		service = TestBed.inject(ChatService);
		playground = TestBed.inject(PlaygroundService);
	});

	it('streams an answer into the pending message, with tool steps and sources', async () => {
		script = (emit) => {
			emit({ type: 'meta', conversationId: 'conv-1', command: null, persist: true });
			emit({ type: 'status', text: 'Думаю…' });
			emit({ type: 'tool.start', id: 't1', name: 'students_count', args: {} });
			emit({
				type: 'tool.end',
				id: 't1',
				name: 'students_count',
				ok: true,
				summary: '25 students',
			});
			emit({ type: 'delta', text: 'Всего ' });
			emit({ type: 'delta', text: '25.' });
			emit({ type: 'sources', kind: 'retrieved', items: [source] });
			emit({
				type: 'done',
				saved: true,
				conversationId: 'conv-1',
				title: 'Сколько студентов',
			});
		};
		await service.send('  сколько студентов  ');

		const [user, answer] = service.messages();
		expect(user).toMatchObject({ role: 'user', content: 'сколько студентов' });
		expect(answer.content).toBe('Всего 25.');
		expect(answer.pending).toBe(false);
		expect(answer.tools).toEqual([
			{ id: 't1', name: 'students_count', state: 'ok', summary: '25 students' },
		]);
		expect(answer.sources).toEqual([source]);
		expect(service.conversationId()).toBe('conv-1');
		expect(service.streaming()).toBe(false);
		expect(api.chat.mock.calls[0][1]).toBeNull();
		expect(api.conversations).toHaveBeenCalled(); // refreshed after a saved exchange
	});

	it('continues the same conversation on the next message', async () => {
		script = (emit) => {
			emit({ type: 'meta', conversationId: 'conv-9', command: null, persist: true });
			emit({ type: 'done', saved: true, conversationId: 'conv-9', title: 't' });
		};
		await service.send('first');
		await service.send('second');
		expect(api.chat.mock.calls[1][1]).toBe('conv-9');
	});

	it('retract removes text that was only a preamble to a tool call', async () => {
		script = (emit) => {
			emit({ type: 'delta', text: 'Сейчас посмотрю. ' });
			emit({ type: 'retract' });
			emit({ type: 'delta', text: 'Готово.' });
		};
		await service.send('q');
		expect(service.messages()[1].content).toBe('Готово.');
	});

	it('/idiot pushes the scene to the playground, marks the exchange as not remembered, and does not adopt a conversation', async () => {
		script = (emit) => {
			emit({ type: 'meta', conversationId: null, command: 'idiot', persist: false });
			emit({
				type: 'playground',
				scene: { objects: [{ type: 'circle', x: 1, y: 1, r: 5 }] },
				source: 'template',
				template: 'bouncing-ball',
				notes: [],
			});
			emit({ type: 'delta', text: 'Сцена отправлена в playground' });
			emit({ type: 'done', saved: false, conversationId: null, title: null });
		};
		await service.send('/idiot шар');
		const answer = service.messages()[1];
		expect(answer.ephemeral).toBe(true);
		expect(answer.scene?.objects).toHaveLength(1);
		expect(playground.scene()?.objects).toHaveLength(1);
		expect(playground.origin()).toMatchObject({
			source: 'template',
			template: 'bouncing-ball',
		});
		expect(service.conversationId()).toBeNull();
	});

	it('a scene the browser rejects is not drawn, and says why', async () => {
		script = (emit) => {
			emit({
				type: 'playground',
				scene: { objects: [{ type: 'script', x: 0, y: 0 }] },
				source: 'scene',
				template: null,
				notes: [],
			});
		};
		await service.send('/idiot x');
		expect(service.messages()[1].scene).toBeNull();
		expect(playground.scene()).toBeNull();
		expect(playground.error()).toMatch(/Сцена отклонена/);
	});

	it('shows errors in the answer, from events and from failed requests', async () => {
		script = (emit) => emit({ type: 'error', message: 'Модель недоступна', statusCode: 503 });
		await service.send('q');
		expect(service.messages()[1]).toMatchObject({ error: true, content: 'Модель недоступна' });

		script = () => {
			throw new Error('Нет соединения');
		};
		await service.send('q2');
		expect(service.messages()[3]).toMatchObject({ error: true, content: 'Нет соединения' });
		expect(service.streaming()).toBe(false);
	});

	it('does not send an empty message or a second one while an answer is streaming', async () => {
		await service.send('   ');
		expect(api.chat).not.toHaveBeenCalled();

		let release!: () => void;
		script = () => new Promise<void>((resolve) => (release = resolve));
		const first = service.send('one');
		await service.send('two');
		expect(api.chat).toHaveBeenCalledTimes(1);
		release();
		await first;
	});

	it('stop aborts the request and leaves the partial answer', async () => {
		let signal!: AbortSignal;
		api.chat.mockImplementationOnce(
			async (
				_t: string,
				_i: string | null,
				onEvent: (event: ChatEvent) => void,
				s?: AbortSignal,
			) => {
				signal = s!;
				onEvent({ type: 'delta', text: 'частичный' });
				await new Promise<void>((resolve) => s!.addEventListener('abort', () => resolve()));
			},
		);
		const sending = service.send('q');
		await Promise.resolve();
		service.stop();
		await sending;
		expect(signal.aborted).toBe(true);
		expect(service.messages()[1]).toMatchObject({
			content: 'частичный',
			pending: false,
			error: false,
		});
	});

	it('loads commands, the agent name and the most recent conversation on first open', async () => {
		api.conversations.mockResolvedValue({
			conversations: [
				{ id: 'c1', title: 'Старый', createdAt: '', updatedAt: '', messageCount: 2 },
			],
		});
		api.conversation.mockResolvedValue({
			conversation: {
				id: 'c1',
				title: 'Старый',
				createdAt: '',
				updatedAt: '',
				messageCount: 2,
				messages: [
					{ id: 'a', role: 'user', content: 'привет', ts: '' },
					{
						id: 'b',
						role: 'assistant',
						content: 'здравствуйте',
						ts: '',
						sources: [source],
						meta: { rag: { status: 'partial', missing: 'нет цены' } },
					},
				],
			},
		});
		await service.ensureLoaded();
		expect(service.agentName()).toBe('Stupid');
		expect(service.commands()).toHaveLength(1);
		expect(service.conversationId()).toBe('c1');
		expect(service.messages().map((message) => message.content)).toEqual([
			'привет',
			'здравствуйте',
		]);
		expect(service.messages()[1]).toMatchObject({
			ragStatus: 'partial',
			missing: 'нет цены',
			sourcesKind: 'cited',
		});

		await service.ensureLoaded();
		expect(api.commands).toHaveBeenCalledTimes(1);
	});

	it('newChat clears the screen and the conversation id', async () => {
		script = (emit) =>
			emit({ type: 'meta', conversationId: 'c', command: null, persist: true });
		await service.send('hi');
		service.newChat();
		expect(service.messages()).toEqual([]);
		expect(service.conversationId()).toBeNull();
	});

	it('forgets the conversation when another user signs in (no leaking between accounts)', async () => {
		script = (emit) =>
			emit({ type: 'meta', conversationId: 'conv-alice', command: null, persist: true });
		TestBed.tick();
		await service.send('секретный вопрос Алисы');
		expect(service.messages()).toHaveLength(2);

		currentUser.set({ id: 2 });
		TestBed.tick();
		expect(service.messages()).toEqual([]);
		expect(service.conversationId()).toBeNull();
		expect(service.conversations()).toEqual([]);
	});

	it('sends how the screen looks with every message, and runs the ui actions the assistant asks for', async () => {
		script = (emit) => {
			emit({ type: 'ui', action: 'appearance.theme', args: { mode: 'dark' } });
			emit({ type: 'delta', text: 'Включил тёмную тему.' });
		};
		await service.send('chuyển app sang nền tối');
		expect(api.chat.mock.calls[0][4]).toMatchObject({ mode: 'light', fontScale: 100, chatOpen: true, path: '/rag' });
		expect(uiActions.run).toHaveBeenCalledWith('appearance.theme', { mode: 'dark' });
		expect(service.messages()[1].content).toBe('Включил тёмную тему.');
		expect(service.messages()[1].tools).toEqual([]);
	});

	it('a ui action the browser refuses is shown as a failed step, not silently dropped', async () => {
		uiActions.run.mockReturnValue({ ok: false, message: 'not a valid color' });
		script = (emit) => emit({ type: 'ui', action: 'appearance.header', args: { color: 'javascript:alert(1)' } });
		await service.send('đổi màu header');
		expect(service.messages()[1].tools).toEqual([{ id: 'ui-0', name: 'ui appearance.header', state: 'error', summary: 'not a valid color' }]);
	});
});

