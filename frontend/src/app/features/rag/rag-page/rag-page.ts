import { DatePipe } from '@angular/common';
import {
	afterNextRender,
	ChangeDetectionStrategy,
	Component,
	computed,
	DestroyRef,
	effect,
	inject,
	signal,
} from '@angular/core';
import { AiApi } from '../../../core/ai/ai-api.service';
import { IndexJob, JobStage, RagAnswer, RagStatus } from '../../../core/ai/ai.models';
import { RagSocket } from '../../../core/ai/rag-socket.service';
import { SourceList } from '../source-list/source-list';

const STAGE_LABELS: Record<JobStage, string> = {
	queued: 'В очереди',
	loading: 'Загрузка сообщений',
	cleaning: 'Очистка сообщений',
	chunking: 'Разбиение на фрагменты',
	embedding: 'Построение эмбеддингов',
	finalizing: 'Завершение',
	completed: 'Готово',
	failed: 'Ошибка',
	cancelled: 'Отменено',
};

const DROP_LABELS: Record<string, string> = {
	service: 'служебные',
	empty: 'без текста',
	noise: 'шум («+», «ап»)',
	duplicate: 'повторы',
	provider: 'исключены источником',
};

const EXAMPLES = [
	'Сколько стоит детская коляска?',
	'Кто продаёт горный велосипед и в каком он состоянии?',
	'Есть ли зимние шины R15?',
	'Кто отдаёт щенков в добрые руки?',
];

/**
 * The RAG page: index status and background indexing with live progress, a question box, the answer
 * and the messages it is based on.
 */
@Component({
	selector: 'app-rag-page',
	changeDetection: ChangeDetectionStrategy.OnPush,
	imports: [DatePipe, SourceList],
	templateUrl: './rag-page.html',
	styleUrl: './rag-page.scss',
})
export class RagPage {
	private readonly api = inject(AiApi);
	protected readonly socket = inject(RagSocket);

	protected readonly examples = EXAMPLES;
	protected readonly status = signal<RagStatus | null>(null);
	protected readonly statusError = signal<string | null>(null);

	protected readonly starting = signal(false);
	protected readonly actionError = signal<string | null>(null);

	protected readonly question = signal('');
	protected readonly asking = signal(false);
	protected readonly answer = signal<RagAnswer | null>(null);
	protected readonly askError = signal<string | null>(null);
	protected readonly asked = signal<string>('');

	/** the live job if there is one, otherwise the one the status call reported */
	protected readonly job = computed<IndexJob | null>(
		() => this.socket.latestJob() ?? this.status()?.latestJob ?? null,
	);
	protected readonly jobActive = computed(
		() => this.job()?.state === 'queued' || this.job()?.state === 'running',
	);
	protected readonly percent = computed(() => progressPercent(this.job()));
	protected readonly dropped = computed(() => {
		const dropped = this.job()?.result?.messages.dropped ?? {};
		return Object.entries(dropped)
			.filter(([, count]) => count > 0)
			.map(([reason, count]) => `${DROP_LABELS[reason] ?? reason}: ${count}`)
			.join(', ');
	});
	protected readonly connection = computed(() => {
		switch (this.socket.state()) {
			case 'open':
				return { text: 'Прогресс по WebSocket', tone: 'ok' };
			case 'polling':
				return { text: 'WebSocket недоступен, прогресс по опросу сервера', tone: 'warn' };
			case 'connecting':
			case 'reconnecting':
				return { text: 'Подключение к каналу прогресса…', tone: 'warn' };
			case 'unavailable':
				return { text: 'Канал прогресса недоступен', tone: 'bad' };
			default:
				return { text: '', tone: 'ok' };
		}
	});

	constructor() {
		afterNextRender(() => {
			this.socket.acquire();
			void this.loadStatus();
		});
		inject(DestroyRef).onDestroy(() => this.socket.release());

		// when a job reaches a final state, the index numbers on the page change: reload them
		let lastState: string | null = null;
		effect(() => {
			const state = this.job()?.state ?? null;
			if (
				lastState !== null &&
				state !== lastState &&
				['completed', 'failed', 'cancelled'].includes(state ?? '')
			) {
				void this.loadStatus();
			}
			lastState = state;
		});
	}

	protected stageLabel(job: IndexJob): string {
		return STAGE_LABELS[job.stage] ?? job.stage;
	}

	protected async loadStatus(): Promise<void> {
		try {
			const status = await this.api.ragStatus();
			this.status.set(status);
			this.statusError.set(null);
			this.socket.track(status.latestJob);
		} catch (error) {
			this.statusError.set(messageOf(error));
		}
	}

	protected async startIndexing(mode: 'incremental' | 'rebuild'): Promise<void> {
		if (this.starting()) return;
		this.starting.set(true);
		this.actionError.set(null);
		try {
			const { job } = await this.api.startIndexing(mode);
			// the id is known at once; the socket (or polling) fills in the progress
			this.socket.track(job);
		} catch (error) {
			this.actionError.set(messageOf(error));
		} finally {
			this.starting.set(false);
		}
	}

	protected async cancel(): Promise<void> {
		const job = this.job();
		if (!job) return;
		try {
			this.socket.track((await this.api.cancelJob(job.id)).job);
		} catch (error) {
			this.actionError.set(messageOf(error));
		}
	}

	protected onQuestion(event: Event): void {
		this.question.set((event.target as HTMLTextAreaElement).value);
	}

	protected useExample(text: string): void {
		this.question.set(text);
		void this.ask();
	}

	protected onKeydown(event: KeyboardEvent): void {
		if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			void this.ask();
		}
	}

	protected async ask(): Promise<void> {
		const question = this.question().trim();
		if (question === '' || this.asking()) return;
		this.asking.set(true);
		this.askError.set(null);
		this.answer.set(null);
		this.asked.set(question);
		try {
			this.answer.set(await this.api.ask(question));
		} catch (error) {
			this.askError.set(messageOf(error));
		} finally {
			this.asking.set(false);
		}
	}

	protected statusText(answer: RagAnswer): string {
		switch (answer.status) {
			case 'full':
				return 'Подтверждено перепиской';
			case 'partial':
				return 'Подтверждено частично';
			case 'none':
				return 'Подтверждения в переписке нет';
			default:
				return 'Ответ не проверен';
		}
	}

	protected shortId(id: string): string {
		return id.replace(/^c_/, '').slice(0, 8);
	}

	protected isSelected(answer: RagAnswer, chunkId: string): boolean {
		return answer.trace.retrieval.selectedChunkIds.includes(chunkId);
	}

	protected seconds(ms: number | undefined): string {
		return ms === undefined ? '—' : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} с`;
	}
}

/** Weighted over the whole run: embedding is by far the longest stage. */
export function progressPercent(job: IndexJob | null): number {
	if (!job) return 0;
	if (job.state === 'completed') return 100;
	const { processedMessages, totalMessages, processedChunks, totalChunks } = job.progress;
	const ratio = (done: number, total: number | null): number =>
		total && total > 0 ? Math.min(1, done / total) : 0;
	switch (job.stage) {
		case 'queued':
			return 0;
		case 'loading':
			return Math.round(ratio(processedMessages, totalMessages) * 10);
		case 'cleaning':
			return 12;
		case 'chunking':
			return 18;
		case 'embedding':
			return Math.round(20 + ratio(processedChunks, totalChunks) * 75);
		case 'finalizing':
			return 97;
		default:
			return job.state === 'failed' || job.state === 'cancelled'
				? Math.round(ratio(processedChunks, totalChunks) * 75 + 20)
				: 0;
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : 'Не удалось выполнить запрос.';
}
