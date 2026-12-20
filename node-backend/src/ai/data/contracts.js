/**
 * Runtime side of the chat data contract described in chat-data.d.ts: coercion, validation and a base
 * class that gives a provider sensible defaults. Plain JavaScript (no build step), typed through the
 * .d.ts file next to it.
 */

export const SCHEMA_VERSION = 1;
export const ATTACHMENT_TYPES = Object.freeze([
	'photo', 'video', 'document', 'audio', 'voice', 'sticker', 'animation', 'contact', 'location', 'poll', 'other',
]);
export const ENTITY_TYPES = Object.freeze(['url', 'phone', 'email', 'mention', 'hashtag', 'other']);
const MAX_TEXT_LENGTH = 20_000;

export class ChatDataContractError extends Error {
	constructor(message, problems = []) {
		super(problems.length > 0 ? `${message}: ${problems.join('; ')}` : message);
		this.name = 'ChatDataContractError';
		this.problems = problems;
	}
}

/** Accepts a Date, an ISO string or Unix seconds; returns an ISO-8601 UTC string or null. */
export function toIsoDate(value) {
	if (value === null || value === undefined || value === '') return null;
	let date;
	if (value instanceof Date) date = value;
	else if (typeof value === 'number') date = new Date(value < 1e12 ? value * 1000 : value);
	else if (typeof value === 'string' && /^\d{9,11}$/.test(value)) date = new Date(Number(value) * 1000);
	else date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function asId(value) {
	if (value === null || value === undefined || value === '') return null;
	return String(value);
}

/** Problems of an already-normalized message; an empty array means it satisfies the contract. */
export function validateMessage(message) {
	const problems = [];
	if (typeof message !== 'object' || message === null || Array.isArray(message)) {
		return ['message must be an object'];
	}
	if (message.schemaVersion !== SCHEMA_VERSION) problems.push(`schemaVersion must be ${SCHEMA_VERSION}`);
	if (typeof message.id !== 'string' || message.id === '') problems.push('id must be a non-empty string');
	if (typeof message.chatId !== 'string' || message.chatId === '') problems.push('chatId must be a non-empty string');
	if (message.kind !== 'message' && message.kind !== 'service') problems.push("kind must be 'message' or 'service'");
	if (typeof message.date !== 'string' || toIsoDate(message.date) === null) problems.push('date must be an ISO-8601 string');
	if (typeof message.author !== 'object' || message.author === null
		|| typeof message.author.name !== 'string' || message.author.name === '') {
		problems.push('author.name must be a non-empty string');
	}
	if (typeof message.text !== 'string') problems.push('text must be a string');
	else if (message.text.length > MAX_TEXT_LENGTH) problems.push(`text is longer than ${MAX_TEXT_LENGTH} characters`);
	for (const field of ['replyToId', 'threadId', 'forwardedFrom']) {
		const value = message[field];
		if (value !== undefined && value !== null && typeof value !== 'string') problems.push(`${field} must be a string or null`);
	}
	return problems;
}

/**
 * Lenient constructor: takes what a provider has (numbers for ids, Date objects, missing optional
 * fields) and returns a strictly valid NormalizedMessage, or throws ChatDataContractError.
 */
export function normalizeMessage(input, { chatId } = {}) {
	if (typeof input !== 'object' || input === null) {
		throw new ChatDataContractError('Invalid message', ['message must be an object']);
	}
	const author = input.author ?? {};
	const message = {
		schemaVersion: SCHEMA_VERSION,
		id: asId(input.id) ?? '',
		chatId: asId(input.chatId ?? chatId) ?? '',
		kind: input.kind ?? 'message',
		date: toIsoDate(input.date) ?? '',
		editedAt: toIsoDate(input.editedAt),
		author: {
			id: asId(author.id),
			name: typeof author.name === 'string' && author.name.trim() !== '' ? author.name.trim() : 'Unknown',
			username: typeof author.username === 'string' && author.username !== '' ? author.username : null,
		},
		text: typeof input.text === 'string' ? input.text : '',
		replyToId: asId(input.replyToId),
		threadId: asId(input.threadId),
		forwardedFrom: typeof input.forwardedFrom === 'string' && input.forwardedFrom !== '' ? input.forwardedFrom : null,
		attachments: Array.isArray(input.attachments)
			? input.attachments.map((item) => ({
				type: ATTACHMENT_TYPES.includes(item?.type) ? item.type : 'other',
				name: item?.name ?? null,
				mimeType: item?.mimeType ?? null,
				sizeBytes: Number.isInteger(item?.sizeBytes) ? item.sizeBytes : null,
			}))
			: [],
		entities: Array.isArray(input.entities)
			? input.entities
				.filter((item) => typeof item?.text === 'string')
				.map((item) => ({
					type: ENTITY_TYPES.includes(item.type) ? item.type : 'other',
					text: item.text,
					href: item.href ?? null,
				}))
			: [],
		lang: typeof input.lang === 'string' ? input.lang : null,
	};
	if (input.cleaning && typeof input.cleaning === 'object') {
		message.cleaning = {
			excluded: input.cleaning.excluded === true,
			reasons: Array.isArray(input.cleaning.reasons) ? input.cleaning.reasons.map(String) : [],
		};
	}
	if (input.extra && typeof input.extra === 'object') message.extra = input.extra;

	const problems = validateMessage(message);
	if (problems.length > 0) throw new ChatDataContractError(`Invalid message ${message.id || '(no id)'}`, problems);
	return message;
}

/** True when `message` passes a MessageQuery filter (everything except `afterId` and `limit`). */
export function matchesQuery(message, query = {}) {
	if (query.kinds && !query.kinds.includes(message.kind)) return false;
	if (query.since && message.date < toIsoDate(query.since)) return false;
	if (query.until && message.date > toIsoDate(query.until)) return false;
	return true;
}

export function compareMessages(first, second) {
	if (first.date !== second.date) return first.date < second.date ? -1 : 1;
	const a = first.id.padStart(24, '0');
	const b = second.id.padStart(24, '0');
	return a < b ? -1 : a > b ? 1 : 0;
}

const REQUIRED_PROVIDER_METHODS = ['describe', 'messages', 'getMessage'];

/** Throws unless `provider` looks like a ChatDataProvider. Used on CHAT_DATA_MODULE results. */
export function assertChatDataProvider(provider) {
	const problems = [];
	if (typeof provider !== 'object' || provider === null) problems.push('provider must be an object');
	else {
		if (typeof provider.id !== 'string' || provider.id === '') problems.push('provider.id must be a non-empty string');
		for (const method of REQUIRED_PROVIDER_METHODS) {
			if (typeof provider[method] !== 'function') problems.push(`provider.${method}() is required`);
		}
	}
	if (problems.length > 0) throw new ChatDataContractError('Object does not implement ChatDataProvider', problems);
	return provider;
}

/** Collects up to `limit` messages of an async iterable (helper for providers and tests). */
export async function collect(iterable, limit = Number.POSITIVE_INFINITY) {
	const result = [];
	for await (const item of iterable) {
		result.push(item);
		if (result.length >= limit) break;
	}
	return result;
}

/**
 * Convenient base class: implement `loadAll()` (returns every NormalizedMessage) and the rest —
 * ordering, filtering, resume with afterId, getMessage(s), describe() — comes for free.
 * Real providers may instead implement the interface directly for streaming/very large exports.
 */
export class BaseChatDataProvider {
	constructor({ id, chatId, title, source = id, capabilities = {} }) {
		this.id = id;
		this.chatId = chatId;
		this.title = title;
		this.source = source;
		this.capabilityOverrides = capabilities;
		this._loaded = null;
	}

	/** @returns {Promise<import('./chat-data.d.ts').NormalizedMessage[]>} */
	async loadAll() {
		throw new Error('loadAll() is not implemented');
	}

	async _data() {
		this._loaded ??= (async () => {
			const messages = (await this.loadAll()).slice().sort(compareMessages);
			const seen = new Set();
			for (const message of messages) {
				if (seen.has(message.id)) {
					throw new ChatDataContractError('Duplicate message id', [`id ${message.id} appears more than once`]);
				}
				seen.add(message.id);
			}
			return { messages, byId: new Map(messages.map((message) => [message.id, message])) };
		})();
		return this._loaded;
	}

	async describe() {
		const { messages } = await this._data();
		return {
			schemaVersion: SCHEMA_VERSION,
			chatId: this.chatId,
			title: this.title,
			source: this.source,
			period: messages.length > 0
				? { from: messages[0].date, to: messages[messages.length - 1].date }
				: null,
			messageCount: messages.length,
			capabilities: {
				preCleaned: false,
				providesChunks: false,
				incremental: true,
				replyLinks: messages.some((message) => message.replyToId),
				...this.capabilityOverrides,
			},
			generatedAt: new Date().toISOString(),
		};
	}

	async *messages(query = {}) {
		const { messages } = await this._data();
		let started = query.afterId === undefined;
		let emitted = 0;
		for (const message of messages) {
			if (!started) {
				if (message.id === String(query.afterId)) started = true;
				continue;
			}
			if (!matchesQuery(message, query)) continue;
			yield message;
			emitted += 1;
			if (query.limit !== undefined && emitted >= query.limit) return;
		}
	}

	async getMessage(id) {
		const { byId } = await this._data();
		return byId.get(String(id)) ?? null;
	}

	async getMessages(ids) {
		const { byId } = await this._data();
		return ids.map((id) => byId.get(String(id))).filter(Boolean);
	}

	async close() {}
}
