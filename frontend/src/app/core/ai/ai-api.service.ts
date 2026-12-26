import { inject, Injectable } from '@angular/core';
import { AiHttp } from './ai-http';
import {
	ChatCommand,
	ChatEvent,
	Conversation,
	ConversationSummary,
	IndexJob,
	OriginalMessage,
	PlaygroundInfo,
	PlaygroundResult,
	RagAnswer,
	RagStatus,
} from './ai.models';

/** Typed calls to the Node.js AI service. The paths are the same-origin gateway's `/api/...`. */
@Injectable({ providedIn: 'root' })
export class AiApi {
	private readonly http = inject(AiHttp);

	// ---- RAG
	ragStatus(): Promise<RagStatus> {
		return this.http.request('GET', '/rag/status');
	}

	/** Queues indexing and returns at once with the job (its id is what the WebSocket reports on). */
	startIndexing(mode: 'incremental' | 'rebuild'): Promise<{ jobId: string; job: IndexJob }> {
		return this.http.request('POST', '/rag/index', { mode });
	}

	cancelJob(jobId: string): Promise<{ job: IndexJob }> {
		return this.http.request('POST', `/rag/jobs/${encodeURIComponent(jobId)}/cancel`);
	}

	listJobs(): Promise<{ jobs: IndexJob[] }> {
		return this.http.request('GET', '/rag/jobs');
	}

	ask(question: string, signal?: AbortSignal): Promise<RagAnswer> {
		return this.http.request('POST', '/rag/ask', { question }, signal);
	}

	originalMessage(id: string): Promise<{ message: OriginalMessage }> {
		return this.http.request('GET', `/rag/messages/${encodeURIComponent(id)}`);
	}

	// ---- assistant
	commands(): Promise<{ agent: string; commands: ChatCommand[] }> {
		return this.http.request('GET', '/assistant/commands');
	}

	conversations(): Promise<{ conversations: ConversationSummary[] }> {
		return this.http.request('GET', '/assistant/conversations');
	}

	conversation(id: string): Promise<{ conversation: Conversation }> {
		return this.http.request('GET', `/assistant/conversations/${encodeURIComponent(id)}`);
	}

	deleteConversation(id: string): Promise<{ status: string }> {
		return this.http.request('DELETE', `/assistant/conversations/${encodeURIComponent(id)}`);
	}

	chat(
		message: string,
		conversationId: string | null,
		onEvent: (event: ChatEvent) => void,
		signal?: AbortSignal,
		/** how the screen looks now (mode, size, colors, chat layout, page): lets the assistant make relative changes */
		uiState?: Record<string, unknown>,
	): Promise<void> {
		const w = typeof window !== 'undefined' ? window.innerWidth : 1280;
		const h = typeof window !== 'undefined' ? window.innerHeight : 720;
		const device = w < 768 ? 'mobile portrait' : 'desktop landscape';
		let themeInfo = 'light theme';
		if (typeof document !== 'undefined') {
			const bg = getComputedStyle(document.body).backgroundColor || 'rgb(255, 255, 255)';
			const nums = bg.match(/\d+/g)?.map(Number) ?? [];
			const lum = (0.299 * (nums[0] ?? 255) + 0.587 * (nums[1] ?? 255) + 0.114 * (nums[2] ?? 255));
			themeInfo = `${lum < 128 ? 'dark' : 'light'} theme (page bg: ${bg})`;
		}
		const viewportHint = `${device} ${w}x${h}, ${themeInfo}`;
		return this.http.stream(
			'/assistant/chat',
			{ message, viewportHint, ...(uiState ? { uiState } : {}), ...(conversationId ? { conversationId } : {}) },
			onEvent,
			signal,
		);
	}

	// ---- playground
	playgroundInfo(): Promise<PlaygroundInfo> {
		return this.http.request('GET', '/playground/info');
	}

	generateScene(prompt: string, signal?: AbortSignal): Promise<PlaygroundResult> {
		return this.http.request('POST', '/playground/generate', { prompt }, signal);
	}
}
