import { sha1 } from './text-utils.js';

/**
 * Stage 2: conversation-aware chunking.
 *
 * Why not fixed-size windows: in a flea-market chat the unit of meaning is an AD together with what
 * people said under it ("Цена?" -> "5600", "Продано"). A fixed window cuts an ad from its price reply
 * or glues two unrelated ads together, and then a question about one item retrieves another one's price.
 *
 * Algorithm:
 *  1. Follow `replyToId` up to the root: root + all descendants = one thread.
 *  2. Merge consecutive standalone messages of the SAME author sent within `burstMinutes` ("burst"): an ad
 *     typed as a photo caption plus a second message with the price is one ad.
 *  3. Each thread/burst becomes one chunk. If it is longer than `maxChars` it is split on message
 *     boundaries; every part repeats the root message (shortened) so a part never loses its subject, and
 *     consecutive parts overlap by one message.
 *
 * The chunk text is what gets embedded: the date once, then "Author: text" lines; replies are marked.
 * A chunk id is derived from the ids of its messages and the chunker version, so re-running on the same
 * data yields the same ids and unchanged chunks are not embedded again.
 */
export const CHUNKER_VERSION = 'thread-v1';

export const DEFAULT_CHUNKING = Object.freeze({
	maxChars: 900,
	burstMinutes: 3,
	rootHeaderChars: 280,
});

function renderLine(message, { isRoot, headerLimit }) {
	const marker = isRoot ? '' : ' (ответ)';
	const text = isRoot && headerLimit && message.text.length > headerLimit
		? `${message.text.slice(0, headerLimit).trimEnd()}…`
		: message.text;
	return `${message.author.name}${marker}: ${text}`;
}

function toChunkMessage(message) {
	return {
		id: message.id,
		author: message.author.name,
		authorId: message.author.id,
		date: message.date,
		text: message.text,
		replyToId: message.replyToId ?? null,
	};
}

function buildChunk(chatId, members, { rootMessage, part, parts, headerLimit }) {
	const lines = members.map((message) => renderLine(message, { isRoot: message.id === rootMessage.id, headerLimit }));
	const date = members[0].date.slice(0, 10);
	const text = `${date}\n${lines.join('\n')}`;
	const messageIds = members.map((message) => message.id);
	const id = `c_${sha1(`${chatId}|${CHUNKER_VERSION}|${messageIds.join(',')}`).slice(0, 24)}`;
	return {
		id,
		chatId,
		text,
		messageIds,
		messages: members.map(toChunkMessage),
		startDate: members[0].date,
		endDate: members[members.length - 1].date,
		authors: [...new Set(members.map((message) => message.author.name))],
		rootMessageId: rootMessage.id,
		meta: { chunker: CHUNKER_VERSION, part, parts, chars: text.length },
	};
}

function splitLongThread(chatId, rootMessage, members, settings) {
	const headerLimit = settings.rootHeaderChars;
	const headerLength = renderLine(rootMessage, { isRoot: true, headerLimit }).length + 12;

	const windows = [];
	let current = [];
	let length = headerLength;
	for (const message of members) {
		if (message.id === rootMessage.id) continue;
		const lineLength = renderLine(message, { isRoot: false }).length + 1;
		if (current.length > 0 && length + lineLength > settings.maxChars) {
			windows.push(current);
			// overlap: the last message of a part opens the next one, so an answer keeps its question
			current = [current[current.length - 1]];
			length = headerLength + renderLine(current[0], { isRoot: false }).length + 1;
		}
		current.push(message);
		length += lineLength;
	}
	if (current.length > 0 && (windows.length === 0 || current.length > 1)) windows.push(current);

	if (windows.length === 0) return [buildChunk(chatId, [rootMessage], { rootMessage, part: 1, parts: 1, headerLimit })];
	return windows.map((window, index) => buildChunk(chatId, [rootMessage, ...window], {
		rootMessage, part: index + 1, parts: windows.length, headerLimit,
	}));
}

export function chunkConversation(messages, options = {}) {
	const settings = { ...DEFAULT_CHUNKING, ...options };
	if (messages.length === 0) return { chunks: [], stats: emptyStats(settings) };

	const sorted = messages.slice().sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1));
	const byId = new Map(sorted.map((message) => [message.id, message]));

	const rootOf = (message) => {
		let current = message;
		for (let depth = 0; depth < 25; depth += 1) {
			const parent = current.replyToId ? byId.get(current.replyToId) : undefined;
			if (!parent) return current;
			current = parent;
		}
		return current;
	};

	// 1. threads
	const threads = new Map();
	for (const message of sorted) {
		const root = rootOf(message);
		let thread = threads.get(root.id);
		if (!thread) {
			thread = { root, members: [] };
			threads.set(root.id, thread);
		}
		thread.members.push(message);
	}

	// 2. bursts: consecutive single-message threads of one author close in time
	const units = [];
	const burstMs = settings.burstMinutes * 60_000;
	let burst = null;
	const flush = () => {
		if (burst) units.push(burst);
		burst = null;
	};
	for (const thread of threads.values()) {
		const isStandalone = thread.members.length === 1;
		if (!isStandalone) {
			flush();
			units.push(thread);
			continue;
		}
		const message = thread.root;
		const sameAuthor = burst
			&& (burst.root.author.id ?? burst.root.author.name) === (message.author.id ?? message.author.name);
		const last = burst?.members[burst.members.length - 1];
		const close = last && Date.parse(message.date) - Date.parse(last.date) <= burstMs;
		if (burst && sameAuthor && close && burst.members.length < 6) {
			burst.members.push(message);
		} else {
			flush();
			burst = { root: message, members: [message] };
		}
	}
	flush();

	// 3. chunks
	const chunks = [];
	for (const unit of units) {
		const members = unit.members.slice().sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1));
		const rendered = `${members[0].date.slice(0, 10)}\n${members
			.map((message) => renderLine(message, { isRoot: message.id === unit.root.id })).join('\n')}`;
		if (rendered.length <= settings.maxChars || members.length === 1) {
			chunks.push(buildChunk(messages[0].chatId, members, { rootMessage: unit.root, part: 1, parts: 1 }));
		} else {
			chunks.push(...splitLongThread(messages[0].chatId, unit.root, members, settings));
		}
	}

	const lengths = chunks.map((chunk) => chunk.text.length);
	return {
		chunks,
		stats: {
			chunker: CHUNKER_VERSION,
			settings,
			messages: messages.length,
			threads: threads.size,
			chunks: chunks.length,
			multiMessageChunks: chunks.filter((chunk) => chunk.messageIds.length > 1).length,
			splitChunks: chunks.filter((chunk) => chunk.meta.parts > 1).length,
			avgChars: Math.round(lengths.reduce((sum, value) => sum + value, 0) / lengths.length),
			maxChars: Math.max(...lengths),
		},
	};
}

function emptyStats(settings) {
	return { chunker: CHUNKER_VERSION, settings, messages: 0, threads: 0, chunks: 0, multiMessageChunks: 0, splitChunks: 0, avgChars: 0, maxChars: 0 };
}
