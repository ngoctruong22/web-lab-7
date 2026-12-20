import { duplicateKey, normalizeText, significantCharacters } from './text-utils.js';

/**
 * Stage 1 of the pipeline. Turns provider messages into the text that is worth searching and says
 * exactly what was dropped and why (the numbers go into the indexing report).
 *
 * Dropped:
 *  - service      join/leave/pin/title-change events: no content;
 *  - empty        no text at all (photo-only messages, stickers): nothing to embed;
 *  - noise        fewer than `minSignificantChars` letters/digits ("+", "👍", "ап", "Up") — unless the message
 *                 takes part in a reply thread, because "Продано" or "5600" under an ad carries facts;
 *  - duplicate    the same author repeated the same text within `duplicateWindowDays` (re-posts, bumps).
 *                 The first copy is kept and counts the repeats (extra.reposts);
 *  - provider     the provider itself marked the message `cleaning.excluded`.
 *
 * Kept messages keep their id, author and date; only the text is normalized. The untouched original
 * is always available from the provider (getMessage), which is how a chunk is traced back to the source.
 */
export const DEFAULT_CLEANING = Object.freeze({
	minSignificantChars: 2,
	duplicateWindowDays: 14,
});

export function cleanMessages(messages, options = {}) {
	const settings = { ...DEFAULT_CLEANING, ...options };
	const dropped = { service: 0, empty: 0, noise: 0, duplicate: 0, provider: 0 };
	const examples = { service: [], empty: [], noise: [], duplicate: [], provider: [] };

	const repliedTo = new Set();
	const ids = new Set(messages.map((message) => message.id));
	for (const message of messages) {
		if (message.replyToId && ids.has(message.replyToId)) repliedTo.add(message.replyToId);
	}

	const drop = (reason, message) => {
		dropped[reason] += 1;
		if (examples[reason].length < 3) examples[reason].push({ id: message.id, text: message.text.slice(0, 60) });
	};

	const kept = [];
	const lastSeen = new Map();
	const windowMs = settings.duplicateWindowDays * 86_400_000;

	for (const message of messages) {
		if (message.cleaning?.excluded) {
			drop('provider', message);
			continue;
		}
		if (message.kind !== 'message') {
			drop('service', message);
			continue;
		}
		const text = normalizeText(message.text);
		if (text === '') {
			drop('empty', message);
			continue;
		}
		const inThread = Boolean(message.replyToId && ids.has(message.replyToId)) || repliedTo.has(message.id);
		if (significantCharacters(text) < settings.minSignificantChars && !inThread) {
			drop('noise', message);
			continue;
		}

		const key = `${message.author.id ?? message.author.name}|${duplicateKey(text)}`;
		const time = Date.parse(message.date);
		const previous = text.length >= 20 ? lastSeen.get(key) : undefined;
		if (previous && time - previous.time <= windowMs && !inThread) {
			previous.kept.extra = { ...previous.kept.extra, reposts: (previous.kept.extra?.reposts ?? 0) + 1, lastRepostAt: message.date };
			previous.time = time;
			drop('duplicate', message);
			continue;
		}

		const cleaned = { ...message, text };
		kept.push(cleaned);
		if (text.length >= 20) lastSeen.set(key, { time, kept: cleaned });
	}

	return {
		messages: kept,
		report: {
			input: messages.length,
			kept: kept.length,
			dropped,
			droppedTotal: Object.values(dropped).reduce((sum, value) => sum + value, 0),
			examples,
			settings,
		},
	};
}
