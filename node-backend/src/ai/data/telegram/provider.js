import { readFile, stat } from 'node:fs/promises';
import { BaseChatDataProvider, ChatDataContractError, SCHEMA_VERSION } from '../contracts.js';
import { DEFAULT_TELEGRAM_OPTIONS, telegramMessageToNormalized } from './normalize.js';
import { ExportShapeError, streamChatExport } from './stream-reader.js';

const MAX_EXAMPLES = 20;

/** Counters and examples collected while the export is processed; shown by describe() and the check script. */
class Diagnostics {
	constructor() {
		this.counters = new Map();
		this.skippedExamples = [];
	}

	count(key, amount = 1) {
		this.counters.set(key, (this.counters.get(key) ?? 0) + amount);
	}

	skip(reason, id) {
		this.count('skipped');
		if (this.skippedExamples.length < MAX_EXAMPLES) this.skippedExamples.push({ id: id ?? null, reason });
	}

	toJSON() {
		return { ...Object.fromEntries(this.counters), skippedExamples: this.skippedExamples };
	}
}

/** Explains what each counter means; used for the human-readable warnings. */
const WARNINGS = {
	dateMismatch: 'date and date_unixtime disagree by more than 15 hours; date_unixtime was used (set TELEGRAM_DATE_SOURCE=date to trust the text date instead)',
	dateFromLocalText: 'no date_unixtime: the local text date was converted with TELEGRAM_UTC_OFFSET_MINUTES',
	mediaNotExported: 'media files were not included in the export (only their captions are available)',
	missingAuthorName: 'the author has no name (deleted account or channel post)',
	skipped: 'messages that could not be converted were skipped',
	duplicateIds: 'messages with a repeated id were skipped (the first one is kept)',
};

/**
 * ChatDataProvider for Telegram Desktop's "Export chat history" (JSON): the module that turns RAW Telegram
 * data into NormalizedMessage. Plug it in with CHAT_DATA_PROVIDER=telegram-export and CHAT_DATA_PATH=<result.json>.
 *
 *  - Streams the file (messages are never all parsed at once) and also accepts a whole-account export
 *    (chats.list[], pick the chat with `chat`: its name or id).
 *  - A message that cannot be converted is skipped and reported, it does not stop the import (`strict: true`
 *    turns that into an error).
 *  - Everything it noticed is in `diagnostics()` and in describe().extra.
 */
export class TelegramExportProvider extends BaseChatDataProvider {
	/**
	 * @param {{ path: string, chatId?: string, title?: string, chat?: string, strict?: boolean } & Partial<typeof DEFAULT_TELEGRAM_OPTIONS>} options
	 */
	constructor({ path, chatId, title, chat, strict = false, ...rest }) {
		super({ id: 'telegram-export', chatId, title, source: 'telegram-export' });
		this.path = path;
		this.chatSelector = chat ? String(chat) : null;
		this.strict = strict;
		this.options = rest;
		this.header = null;
		this.diag = new Diagnostics();
		this.fileBytes = null;
	}

	async loadAll() {
		this.fileBytes = (await stat(this.path).catch(() => null))?.size ?? null;
		if (this.fileBytes === null) throw new ChatDataContractError(`Telegram export not found: ${this.path}`);

		const messages = [];
		const seen = new Set();
		let raws = 0;

		const consume = (raw) => {
			raws += 1;
			try {
				const message = telegramMessageToNormalized(raw, { chatId: this.chatId, diag: this.diag, ...this.options });
				if (seen.has(message.id)) {
					this.diag.skip('duplicate message id', message.id);
					this.diag.count('duplicateIds');
					return;
				}
				seen.add(message.id);
				messages.push(message);
			} catch (error) {
				if (this.strict) throw error;
				this.diag.skip(error.message, raw?.id);
			}
		};

		try {
			for await (const item of streamChatExport(this.path)) {
				if (item.kind === 'header') this.#acceptHeader(item.header);
				else if (item.kind === 'message') consume(item.raw);
				else {
					if (this.strict) throw new ChatDataContractError(item.reason);
					this.diag.skip(item.reason, null);
				}
			}
		} catch (error) {
			if (!(error instanceof ExportShapeError) || raws > 0) {
				if (error instanceof ExportShapeError) throw new ChatDataContractError(`Telegram export is damaged: ${error.message}`);
				throw error;
			}
			// not a single-chat file: maybe a whole-account export
			const chat = await this.#pickChatFromAccountExport();
			for (const raw of chat.messages) consume(raw);
		}

		if (!this.chatId) this.chatId = String(this.header?.id ?? 'telegram-chat');
		for (const message of messages) message.chatId = this.chatId;

		const ids = new Set(messages.map((message) => message.id));
		this.diag.count('repliesToMessagesNotInExport', messages.filter((message) => message.replyToId && !ids.has(message.replyToId)).length);
		this.diag.count('converted', messages.length);
		this.diag.count('rawMessages', raws);
		return messages;
	}

	#acceptHeader(header) {
		this.header = header;
		if (typeof header?.name === 'string' && header.name !== '') this.title = header.name;
	}

	async #pickChatFromAccountExport() {
		let document;
		try {
			document = JSON.parse(await readFile(this.path, 'utf8'));
		} catch (error) {
			throw new ChatDataContractError(`Telegram export ${this.path} is not valid JSON: ${error.message}`);
		}
		const chats = document?.chats?.list;
		if (!Array.isArray(chats)) {
			throw new ChatDataContractError('The file has no "messages" array and no chats.list: is it a Telegram Desktop JSON export?');
		}
		const describe = (item) => `"${item.name ?? '(no name)'}" (id ${item.id})`;
		let chat;
		if (this.chatSelector) {
			chat = chats.find((item) => String(item.id) === this.chatSelector || item.name === this.chatSelector);
			if (!chat) throw new ChatDataContractError(`No chat "${this.chatSelector}" in the export. Available: ${chats.map(describe).join(', ')}`);
		} else if (chats.length === 1) {
			[chat] = chats;
		} else {
			throw new ChatDataContractError(`The export holds ${chats.length} chats; set TELEGRAM_CHAT to one of: ${chats.map(describe).join(', ')}`);
		}
		if (!Array.isArray(chat.messages)) throw new ChatDataContractError(`Chat ${describe(chat)} has no messages`);
		this.#acceptHeader({ name: chat.name, type: chat.type, id: chat.id });
		this.diag.count('accountExport');
		return chat;
	}

	/** Everything the import noticed, with a readable list of warnings. */
	diagnostics() {
		const data = this.diag.toJSON();
		const warnings = [];
		for (const [key, text] of Object.entries(WARNINGS)) if (data[key]) warnings.push(`${data[key]} × ${text}`);
		for (const key of Object.keys(data)) if (key.startsWith('unknownMediaType:')) warnings.push(`${data[key]} × media of an unknown type "${key.slice(17)}" stored as "other"`);
		if (data.repliesToMessagesNotInExport) warnings.push(`${data.repliesToMessagesNotInExport} × reply to a message that is not in the export (deleted or older); kept as a reply link`);
		return { file: this.path, fileBytes: this.fileBytes, ...data, warnings };
	}

	async describe() {
		const info = await super.describe();
		return {
			...info,
			capabilities: { ...info.capabilities, replyLinks: true },
			extra: {
				telegram: this.header ? { id: this.header.id ?? null, type: this.header.type ?? null, name: this.header.name ?? null } : null,
				diagnostics: this.diagnostics(),
				schemaVersion: SCHEMA_VERSION,
			},
		};
	}
}
