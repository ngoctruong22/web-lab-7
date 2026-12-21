import { readFile } from 'node:fs/promises';
import { BaseChatDataProvider, ChatDataContractError, normalizeMessage } from './contracts.js';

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

// The Telegram Desktop export adapter lives in ./telegram/ (streaming reader, full field mapping, diagnostics).
export { TelegramExportProvider, telegramMessageToNormalized } from './telegram/index.js';
