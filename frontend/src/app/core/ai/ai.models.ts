/** Shapes of what the Node.js service (RAG, assistant, playground) sends. */

export type JobState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type JobStage =
	| 'queued'
	| 'loading'
	| 'cleaning'
	| 'chunking'
	| 'embedding'
	| 'finalizing'
	| 'completed'
	| 'failed'
	| 'cancelled';

export interface IndexJobProgress {
	processedMessages: number;
	totalMessages: number | null;
	processedChunks: number;
	totalChunks: number | null;
}

export interface IndexJobResult {
	runId: string;
	mode: 'incremental' | 'rebuild';
	durationMs: number;
	dataset: {
		chatId: string;
		title: string;
		source: string;
		period: { from: string; to: string } | null;
	};
	messages: {
		loaded: number;
		kept: number;
		droppedTotal: number;
		dropped: Record<string, number>;
	};
	chunks: {
		total: number;
		embedded: number;
		skippedUnchanged: number;
		removedStale: number;
		stats: {
			chunker: string;
			avgChars?: number;
			maxChars?: number;
			multiMessageChunks?: number;
		};
	};
	embedding: { model: string; dimensions: number; semantic: boolean };
	store: { kind: string; collection: string; points: number };
	recreated: string | null;
}

export interface IndexJob {
	id: string;
	kind: 'index';
	state: JobState;
	stage: JobStage;
	params: { mode?: 'incremental' | 'rebuild'; limit?: number };
	requestedBy: string;
	createdAt: string;
	startedAt: string | null;
	finishedAt: string | null;
	progress: IndexJobProgress;
	error: { message: string; stage?: string } | null;
	result: IndexJobResult | null;
}

export interface RagStatus {
	index: {
		ready: boolean;
		store: { kind: string; collection: string; dimensions: number | null; count: number };
		embedding: { model: string; dimensions: number | null; semantic: boolean };
		llm: { model: string; kind: string };
	};
	dataset:
		| {
				ok: true;
				title: string;
				chatId: string;
				source: string;
				messageCount: number;
				period: { from: string; to: string } | null;
		  }
		| { ok: false; error: string };
	llm: { model: string; ok: boolean; detail?: string };
	latestJob: IndexJob | null;
	isAdmin: boolean;
}

export type AnswerStatus = 'full' | 'partial' | 'none' | 'unverified';

/** A chat message that supports (or was found for) an answer. */
export interface SourceItem {
	messageId: string;
	quote: string;
	quoteVerified: boolean;
	author: string;
	authorId: string | null;
	date: string;
	text: string;
	replyToId: string | null;
	chunkId: string;
	score: number;
}

export interface RagTrace {
	question: string;
	retrieval: {
		minScore: number;
		relativeCutoff: number;
		topK: number;
		candidates: { chunkId: string; score: number; messageIds: string[] }[];
		selectedChunkIds: string[];
		contextChars: number;
	};
	llm: { model: string; attempts: number; rawOutput: string } | null;
	timings: { embedMs?: number; searchMs?: number; llmMs?: number; totalMs?: number };
	downgraded?: string;
}

export interface RagAnswer {
	status: AnswerStatus;
	answer: string;
	missing: string | null;
	sources: SourceItem[];
	trace: RagTrace;
}

export interface OriginalMessage {
	id: string;
	date: string;
	author: { id: string | null; name: string };
	text: string;
	replyToId?: string | null;
	attachments?: { type: string }[];
}

export interface ConversationSummary {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	messageCount: number;
}

export interface StoredMessage {
	id: string;
	role: 'user' | 'assistant';
	content: string;
	ts: string;
	sources?: SourceItem[];
	meta?: {
		tools?: { name: string; ok: boolean }[];
		rag?: { status: AnswerStatus; missing: string | null };
	};
}

export interface Conversation extends ConversationSummary {
	messages: StoredMessage[];
}

export interface ChatCommand {
	name: string;
	usage: string;
	description: string;
	needsArgs: boolean;
}

/** Events of POST /api/assistant/chat (Server-Sent Events). */
export type ChatEvent =
	| { type: 'meta'; conversationId: string | null; command: string | null; persist: boolean }
	| { type: 'status'; text: string }
	| { type: 'tool.start'; id: string; name: string; args: unknown }
	| { type: 'tool.end'; id: string; name: string; ok: boolean; summary: string }
	| { type: 'delta'; text: string }
	| { type: 'retract' }
	| { type: 'sources'; kind: 'cited' | 'retrieved'; items: SourceItem[] }
	| {
			type: 'playground';
			overlay?: boolean;
			scene: unknown;
			source: string;
			template: string | null;
			notes: string[];
	  }
	| { type: 'theme.clear' }
	/** The assistant changed something in the browser (appearance, chat layout, navigation); UiActionService runs it. */
	| { type: 'ui'; action: string; args: Record<string, unknown> }
	| { type: 'job'; jobId: string }
	| { type: 'cleared'; conversationId: string }
	| { type: 'done'; saved: boolean; conversationId: string | null; title: string | null }
	| { type: 'error'; message: string; statusCode: number };

export interface TemplateInfo {
	id: string;
	title: string;
	description: string;
	params: Record<
		string,
		{ type: string; default: unknown; min?: number; max?: number; description: string }
	>;
}

export interface PlaygroundInfo {
	schemaVersion: number;
	objectTypes: string[];
	effects: { name: string; description: string }[];
	templates: TemplateInfo[];
	schemaDoc: string;
}

export interface PlaygroundResult {
	scene: unknown;
	source: 'template' | 'scene' | 'fallback';
	template: string | null;
	attempts: number;
	model: string;
	notes: string[];
}
