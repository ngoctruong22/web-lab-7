import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertChatDataProvider, ChatDataContractError } from './contracts.js';
import { MockChatDataProvider } from './mock-provider.js';
import { JsonlChatDataProvider, TelegramExportProvider } from './providers.js';

export * from './contracts.js';
export { InMemoryChatDataProvider, JsonlChatDataProvider, TelegramExportProvider } from './providers.js';
export { MockChatDataProvider } from './mock-provider.js';

/**
 * Chooses the ChatDataProvider from the configuration.
 *   mock             synthetic data, no files needed
 *   jsonl            CHAT_DATA_PATH = NormalizedMessage per line
 *   telegram-export  CHAT_DATA_PATH = Telegram Desktop result.json (baseline adapter)
 *   module           CHAT_DATA_MODULE = path of a JS module exporting createChatDataProvider(options)
 */
export async function createChatDataProvider(chatData) {
	const options = { chatId: chatData.chatId, title: chatData.chatTitle, path: chatData.path };
	switch (chatData.provider) {
		case 'mock':
			return new MockChatDataProvider({ chatId: options.chatId, title: options.title, count: chatData.mockMessages });
		case 'jsonl':
		case 'telegram-export': {
			if (!chatData.path) throw new ChatDataContractError('CHAT_DATA_PATH is required for this provider');
			if (chatData.provider === 'jsonl') {
				return new JsonlChatDataProvider({ path: resolve(chatData.path), chatId: options.chatId, title: options.title });
			}
			return new TelegramExportProvider({
				path: resolve(chatData.path),
				chatId: options.chatId,
				title: options.title,
				utcOffsetMinutes: chatData.telegramUtcOffsetMinutes,
				dateSource: chatData.telegramDateSource,
				strict: chatData.telegramStrict,
				chat: chatData.telegramChat || undefined,
			});
		}
		case 'module': {
			if (!chatData.modulePath) throw new ChatDataContractError('CHAT_DATA_MODULE is required for CHAT_DATA_PROVIDER=module');
			const imported = await import(pathToFileURL(resolve(chatData.modulePath)).href);
			if (typeof imported.createChatDataProvider !== 'function') {
				throw new ChatDataContractError(`${chatData.modulePath} must export createChatDataProvider(options)`);
			}
			return assertChatDataProvider(await imported.createChatDataProvider(options));
		}
		default:
			throw new ChatDataContractError(`Unknown chat data provider: ${chatData.provider}`);
	}
}
