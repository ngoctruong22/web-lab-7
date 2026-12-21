import { TelegramExportProvider } from './provider.js';

export { DEFAULT_TELEGRAM_OPTIONS, telegramMessageToNormalized, parseNaiveDate } from './normalize.js';
export { TelegramExportProvider } from './provider.js';
export { ExportShapeError, streamChatExport } from './stream-reader.js';

/**
 * Entry point for CHAT_DATA_MODULE=./src/ai/data/telegram/index.js
 * (the same provider is also selectable as CHAT_DATA_PROVIDER=telegram-export).
 */
export function createChatDataProvider({ chatId, title, path, ...rest }) {
	return new TelegramExportProvider({ path, chatId, title, ...rest });
}
