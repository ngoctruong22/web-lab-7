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
	): Promise<void> {
		return this.http.stream(
			'/assistant/chat',
			{ message, ...(conversationId ? { conversationId } : {}) },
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
