import { clip, oneLine } from './common.js';

export function createAdsSkill({ rag }) {
	return {
		name: 'ads',
		commands: [
			{
				name: 'search',
				usage: 'ads search <query> [--limit N<=8]',
				flags: { limit: 'int' },
				min: 1,
				async run({ positional, flags }, ctx) {
					let items;
					try {
						items = await rag.search(positional.join(' '), { limit: Math.min(Math.max(flags.limit ?? 4, 1), 8), signal: ctx.signal });
					} catch (error) {
						if (error.name === 'NotIndexedError') return 'The Telegram chat has not been indexed yet (an administrator has to run indexing).';
						throw error;
					}
					if (items.length === 0) return 'No matching messages in the chat.';
					for (const item of items) ctx.sources.set(item.messageId, item);
					return items.map((item) => `#${item.messageId} ${item.date.slice(0, 10)} ${item.author}: ${clip(oneLine(item.text), 320)}`).join('\n');
				},
			},
		],
	};
}
