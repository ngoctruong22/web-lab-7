import { readFile } from 'node:fs/promises';
import { BaseChatDataProvider, ChatDataContractError, normalizeMessage, toIsoDate } from './contracts.js';

/** Messages held in memory. The simplest possible provider: ideal as a test double. */
export class InMemoryChatDataProvider extends BaseChatDataProvider {
	constructor({ messages, chatId = 'test-chat', title = 'Test chat', id = 'memory', ...rest }) {
		super({ id, chatId, title, ...rest });
		this.initial = messages;
	}

	async loadAll() {
		return this.initial.map((message) => normalizeMessage(message, { chatId: this.chatId }));
	}
}

/**
 * One NormalizedMessage per line (see chat-data.schema.json). The cheapest way to connect any
 * exporter: write the .jsonl file, point CHAT_DATA_PATH at it. An optional first line
 * {"_meta": {"title": "...", "chatId": "..."}} sets the dataset title and id.
 */
export class JsonlChatDataProvider extends BaseChatDataProvider {
	constructor({ path, chatId, title }) {
		super({ id: 'jsonl', chatId, title, source: 'jsonl' });
		this.path = path;
	}

	async loadAll() {
		const text = await readFile(this.path, 'utf8');
		const messages = [];
		const lines = text.split(/\r?\n/);
		for (let index = 0; index < lines.length; index += 1) {
			const line = lines[index].trim();
			if (line === '') continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				throw new ChatDataContractError(`Invalid JSON on line ${index + 1} of ${this.path}`);
			}
			if (record?._meta) {
				if (typeof record._meta.title === 'string') this.title = record._meta.title;
				if (typeof record._meta.chatId === 'string') this.chatId = record._meta.chatId;
				continue;
			}
			messages.push(normalizeMessage(record, { chatId: this.chatId }));
		}
		return messages;
	}
}

const ENTITY_TYPE_MAP = {
	link: 'url', text_link: 'url', phone: 'phone', email: 'email', mention: 'mention',
	mention_name: 'mention', hashtag: 'hashtag',
};
const MEDIA_TYPE_MAP = {
	video_file: 'video', video_message: 'video', voice_message: 'voice', audio_file: 'audio',
	sticker: 'sticker', animation: 'animation',
};

function flattenTelegramText(message) {
	if (Array.isArray(message.text_entities)) return message.text_entities.map((part) => part.text ?? '').join('');
	if (typeof message.text === 'string') return message.text;
	if (Array.isArray(message.text)) {
		return message.text.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).join('');
	}
	return '';
}

/** Maps one message of Telegram Desktop's result.json to the contract. Exported for tests. */
export function telegramMessageToNormalized(raw, { chatId }) {
	const attachments = [];
	if (raw.photo) attachments.push({ type: 'photo', name: String(raw.photo) });
	if (raw.file) {
		attachments.push({
			type: MEDIA_TYPE_MAP[raw.media_type] ?? 'document',
			name: String(raw.file),
			mimeType: raw.mime_type ?? null,
			sizeBytes: Number.isInteger(raw.file_size) ? raw.file_size : null,
		});
	} else if (raw.media_type && MEDIA_TYPE_MAP[raw.media_type]) {
		attachments.push({ type: MEDIA_TYPE_MAP[raw.media_type] });
	}
	if (raw.contact_information) attachments.push({ type: 'contact' });
	if (raw.location_information) attachments.push({ type: 'location' });
	if (raw.poll) attachments.push({ type: 'poll' });

	const entities = Array.isArray(raw.text_entities)
		? raw.text_entities
			.filter((part) => part.type && part.type !== 'plain' && ENTITY_TYPE_MAP[part.type])
			.map((part) => ({ type: ENTITY_TYPE_MAP[part.type], text: part.text ?? '', href: part.href ?? null }))
		: [];

	const isService = raw.type === 'service';
	return normalizeMessage({
		id: raw.id,
		chatId,
		kind: isService ? 'service' : 'message',
		// date_unixtime is exact; "date" in the export is local time without a zone.
		date: raw.date_unixtime ? toIsoDate(Number(raw.date_unixtime)) : toIsoDate(raw.date),
		editedAt: raw.edited_unixtime ? toIsoDate(Number(raw.edited_unixtime)) : null,
		author: {
			id: raw.from_id ?? raw.actor_id ?? null,
			name: raw.from ?? raw.actor ?? 'Unknown',
		},
		text: isService ? '' : flattenTelegramText(raw),
		replyToId: raw.reply_to_message_id ?? null,
		forwardedFrom: raw.forwarded_from ?? null,
		attachments,
		entities,
		extra: isService && raw.action ? { action: raw.action } : undefined,
	});
}

/**
 * BASELINE reference adapter for Telegram Desktop's "Export chat history" -> JSON (result.json).
 * It exists so the pipeline can be run end to end and the contract is proven against the real export
 * shape. The dedicated data-processing module replaces it through CHAT_DATA_PROVIDER=module without
 * touching anything else.
 */
export class TelegramExportProvider extends BaseChatDataProvider {
	constructor({ path, chatId, title }) {
		super({ id: 'telegram-export', chatId, title, source: 'telegram-export' });
		this.path = path;
	}

	async loadAll() {
		let document;
		try {
			document = JSON.parse(await readFile(this.path, 'utf8'));
		} catch (error) {
			throw new ChatDataContractError(`Cannot read Telegram export ${this.path}: ${error.message}`);
		}
		if (!Array.isArray(document?.messages)) {
			throw new ChatDataContractError('Telegram export has no "messages" array (is it result.json of one chat?)');
		}
		if (typeof document.name === 'string' && document.name !== '') this.title = document.name;
		return document.messages.map((raw) => telegramMessageToNormalized(raw, { chatId: this.chatId }));
	}
}
