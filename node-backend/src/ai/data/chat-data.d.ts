/**
 * Chat data contract (schema version 1).
 *
 * This is the ONLY thing the RAG module knows about the Telegram side. The module that parses the raw
 * Telegram export (or the Telegram API) implements `ChatDataProvider` and hands it to the project; the
 * project never looks at raw Telegram JSON. Anything that implements this interface can be plugged in:
 * the real exporter, the bundled mock, a JSONL file, a test double.
 *
 *   raw Telegram data ──(friend's module)──▶ NormalizedMessage ──(this project)──▶ cleaning ─▶ chunking
 *                                                                                   ─▶ ChatChunk ─▶ embeddings ─▶ vector store
 *
 * Rules a provider must follow:
 *  - ids are STRINGS (Telegram ids are int64; JSON numbers lose precision above 2^53);
 *  - dates are ISO-8601 UTC strings ("2025-03-14T15:22:10.000Z");
 *  - messages come out in chronological order (date, then id), and the order is stable between calls;
 *  - `text` is plain text: no markdown/HTML, entities live in `entities`;
 *  - nothing is dropped silently: service messages and media-only messages are returned with
 *    `kind: 'service'` / empty `text` — the project decides what to exclude and reports it.
 */

export type ISODateTime = string;

export interface MessageAuthor {
	/** Stable id of the author ("user123456"), or null when unknown (channel posts, deleted accounts). */
	id: string | null;
	/** Display name as shown in the chat. Never empty: use "Unknown" when the export has none. */
	name: string;
	username?: string | null;
}

export type AttachmentType =
	| 'photo' | 'video' | 'document' | 'audio' | 'voice' | 'sticker'
	| 'animation' | 'contact' | 'location' | 'poll' | 'other';

export interface MessageAttachment {
	type: AttachmentType;
	name?: string | null;
	mimeType?: string | null;
	sizeBytes?: number | null;
}

export type EntityType = 'url' | 'phone' | 'email' | 'mention' | 'hashtag' | 'other';

export interface MessageEntity {
	type: EntityType;
	text: string;
	href?: string | null;
}

export interface NormalizedMessage {
	schemaVersion: 1;
	/** Id of the message inside the chat (string). Unique per chat. */
	id: string;
	chatId: string;
	/** 'message' = written by a person; 'service' = join/leave/pin/title change... */
	kind: 'message' | 'service';
	date: ISODateTime;
	editedAt?: ISODateTime | null;
	author: MessageAuthor;
	/** Plain text (caption for media). Empty string when the message has no text. */
	text: string;
	/** Id of the message this one replies to, if any. Basis of the thread-aware chunking. */
	replyToId?: string | null;
	/** Forum topic id, if the chat is a forum. */
	threadId?: string | null;
	forwardedFrom?: string | null;
	attachments?: MessageAttachment[];
	entities?: MessageEntity[];
	/** Language hint ("ru"), optional. */
	lang?: string | null;
	/**
	 * Set when the provider already cleaned the data. The project still re-validates, but trusts an
	 * explicit exclusion (`excluded: true`) and records its reasons in the cleaning report.
	 */
	cleaning?: { excluded: boolean; reasons: string[] };
	/** Free-form data the provider wants to keep; passed through to chunk payloads untouched. */
	extra?: Record<string, unknown>;
}

export interface ProviderCapabilities {
	/** The provider already removed service/noise messages; the cleaning stage may be light. */
	preCleaned: boolean;
	/** The provider implements `chunks()` itself and the project should use them. */
	providesChunks: boolean;
	/** `messages({ afterId | since })` is honoured (resumable / incremental indexing). */
	incremental: boolean;
	/** `replyToId` is filled whenever Telegram has it. */
	replyLinks: boolean;
}

export interface DatasetInfo {
	schemaVersion: 1;
	chatId: string;
	title: string;
	/** "telegram-export" | "telegram-api" | "mock" | "jsonl" | any other label. */
	source: string;
	/** Period covered by the data (first and last message date), null when empty. */
	period: { from: ISODateTime; to: ISODateTime } | null;
	/** Total number of messages the provider returns (all kinds). */
	messageCount: number;
	capabilities: ProviderCapabilities;
	generatedAt: ISODateTime;
	extra?: Record<string, unknown>;
}

export interface MessageQuery {
	since?: ISODateTime;
	until?: ISODateTime;
	/** Resume after this message id (exclusive). */
	afterId?: string;
	limit?: number;
	/** Default: both kinds. */
	kinds?: Array<'message' | 'service'>;
}

export interface ChunkMessage {
	id: string;
	author: string;
	authorId: string | null;
	date: ISODateTime;
	text: string;
	replyToId: string | null;
}

/** A retrievable piece of the conversation. Always carries the link to its source messages. */
export interface ChatChunk {
	/** Deterministic: the same messages + chunker version always give the same id. */
	id: string;
	chatId: string;
	/** What is embedded. */
	text: string;
	messageIds: string[];
	/** Snapshot used to show verbatim quotes; the original is always restorable through getMessage(). */
	messages: ChunkMessage[];
	startDate: ISODateTime;
	endDate: ISODateTime;
	authors: string[];
	rootMessageId: string;
	meta: { chunker: string; [key: string]: unknown };
}

export interface ChatDataProvider {
	/** Short stable id of the implementation ("telegram-export", "mock"...). */
	readonly id: string;
	describe(): Promise<DatasetInfo>;
	/** Streams messages in chronological order. */
	messages(query?: MessageQuery): AsyncIterable<NormalizedMessage>;
	/** The original message (for "restore the source of a chunk"). Resolves to null when unknown. */
	getMessage(id: string): Promise<NormalizedMessage | null>;
	getMessages(ids: string[]): Promise<NormalizedMessage[]>;
	/** Only when `capabilities.providesChunks`. */
	chunks?(): AsyncIterable<ChatChunk>;
	close?(): Promise<void>;
}

/**
 * What a module plugged in through CHAT_DATA_MODULE must export:
 *   export async function createChatDataProvider(options: { chatId: string; title: string; path: string }): Promise<ChatDataProvider>
 */
export type ChatDataProviderFactory = (options: {
	chatId: string;
	title: string;
	path: string;
}) => Promise<ChatDataProvider> | ChatDataProvider;
