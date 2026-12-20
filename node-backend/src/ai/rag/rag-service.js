import { completeChat } from '../llm/index.js';
import { formatChunkForPrompt, NOT_FOUND_TEXT, RAG_ANSWER_SCHEMA, ragSystemPrompt, ragUserPrompt } from './prompts.js';
import { squashWhitespace } from './text-utils.js';

export class NotIndexedError extends Error {
	constructor() {
		super('The index is empty. An administrator has to run indexing first.');
		this.name = 'NotIndexedError';
		this.statusCode = 409;
	}
}

export class BadQuestionError extends Error {
	constructor(message) {
		super(message);
		this.name = 'BadQuestionError';
		this.statusCode = 400;
	}
}

const MAX_QUESTION_CHARS = 500;
const MAX_QUOTE_CHARS = 220;

/** Picks what goes into the prompt: relevant enough, close to the best hit, within the character budget. */
export function selectContext(hits, { topK, minScore, relativeCutoff, maxChars }) {
	const sorted = hits.slice().sort((a, b) => b.score - a.score);
	if (sorted.length === 0 || sorted[0].score < minScore) return [];
	const cutoff = Math.max(minScore, sorted[0].score * relativeCutoff);
	const selected = [];
	let budget = maxChars;
	for (const hit of sorted) {
		if (hit.score < cutoff || selected.length >= topK) break;
		const length = hit.payload.text.length + 80;
		if (selected.length > 0 && length > budget) continue;
		selected.push(hit);
		budget -= length;
	}
	return selected;
}

function extractJson(text) {
	const trimmed = text.trim();
	try {
		return JSON.parse(trimmed);
	} catch {
		const start = trimmed.indexOf('{');
		const end = trimmed.lastIndexOf('}');
		if (start !== -1 && end > start) {
			try {
				return JSON.parse(trimmed.slice(start, end + 1));
			} catch {
				return null;
			}
		}
		return null;
	}
}

function normalizeQuote(value) {
	return squashWhitespace(value.toLowerCase()).replace(/^["«“'…. ]+|["»”'…. ]+$/g, '');
}

/**
 * Checks the model's claims against the retrieved messages. A source is kept only if its id is a
 * message that was really in the context; its quote is "verified" when it is a verbatim part of that
 * message (case/whitespace aside), otherwise the shown quote is replaced by an excerpt of the real message.
 */
export function verifyAnswer(parsed, contextMessages) {
	const sources = [];
	const seen = new Set();
	for (const item of Array.isArray(parsed?.sources) ? parsed.sources : []) {
		const id = String(item?.id ?? '').trim();
		const message = contextMessages.get(id);
		if (!message || seen.has(id)) continue;
		seen.add(id);
		const claimed = typeof item.quote === 'string' ? item.quote.trim() : '';
		const verified = claimed.length >= 3 && normalizeQuote(message.text).includes(normalizeQuote(claimed));
		const excerpt = squashWhitespace(message.text).slice(0, MAX_QUOTE_CHARS);
		sources.push({
			messageId: message.id,
			quote: verified ? claimed.slice(0, MAX_QUOTE_CHARS) : excerpt,
			quoteVerified: verified,
			author: message.author,
			authorId: message.authorId,
			date: message.date,
			text: message.text.slice(0, 1_500),
			replyToId: message.replyToId,
			chunkId: message.chunkId,
			score: message.score,
		});
	}
	return sources;
}

export class RagService {
	constructor({ provider, embedder, store, llm, settings, chatTitle }) {
		this.provider = provider;
		this.embedder = embedder;
		this.store = store;
		this.llm = llm;
		this.settings = settings;
		this.chatTitle = chatTitle;
	}

	async retrieve(question, { topK = this.settings.topK, signal } = {}) {
		const started = Date.now();
		const [vector] = await this.embedder.embed([question], { signal });
		const embedMs = Date.now() - started;
		const searchStarted = Date.now();
		const hits = await this.store.search(vector, { limit: Math.max(topK * 3, 12), minScore: -1 });
		const searchMs = Date.now() - searchStarted;
		const selected = selectContext(hits, {
			topK,
			minScore: this.settings.minScore,
			relativeCutoff: this.settings.relativeCutoff,
			maxChars: this.settings.contextMaxChars,
		});
		return { hits, selected, timings: { embedMs, searchMs } };
	}

	/**
	 * Answers from the chat. Flow: retrieve -> (nothing relevant? say so, no LLM call) -> LLM with the
	 * numbered fragments -> verify every cited message against the context -> status full/partial/none.
	 */
	async ask(question, { topK, signal } = {}) {
		const text = typeof question === 'string' ? squashWhitespace(question) : '';
		if (text.length < 2) throw new BadQuestionError('Question is empty');
		if (text.length > MAX_QUESTION_CHARS) throw new BadQuestionError(`Question is longer than ${MAX_QUESTION_CHARS} characters`);
		if ((await this.store.count()) === 0) throw new NotIndexedError();

		const started = Date.now();
		const { hits, selected, timings } = await this.retrieve(text, { topK, signal });
		const trace = {
			question: text,
			retrieval: {
				minScore: this.settings.minScore,
				relativeCutoff: this.settings.relativeCutoff,
				topK: topK ?? this.settings.topK,
				candidates: hits.slice(0, 10).map((hit) => ({ chunkId: hit.id, score: Number(hit.score.toFixed(4)), messageIds: hit.payload.messageIds })),
				selectedChunkIds: selected.map((hit) => hit.id),
				contextChars: selected.reduce((sum, hit) => sum + hit.payload.text.length, 0),
			},
			llm: null,
			timings: { ...timings },
		};

		if (selected.length === 0) {
			trace.timings.totalMs = Date.now() - started;
			return { status: 'none', answer: NOT_FOUND_TEXT, missing: null, sources: [], trace };
		}

		const contextMessages = new Map();
		const blocks = selected.map((hit, index) => {
			for (const message of hit.payload.messages) {
				if (!contextMessages.has(message.id)) contextMessages.set(message.id, { ...message, chunkId: hit.id, score: Number(hit.score.toFixed(4)) });
			}
			return formatChunkForPrompt(hit.payload, index, hit.score);
		});

		const llmStarted = Date.now();
		const messages = [
			{ role: 'system', content: ragSystemPrompt(this.chatTitle) },
			{ role: 'user', content: ragUserPrompt(text, blocks) },
		];
		let parsed = null;
		let raw = '';
		let attempts = 0;
		while (parsed === null && attempts < 2) {
			attempts += 1;
			const reply = await completeChat(this.llm, { messages, format: RAG_ANSWER_SCHEMA, temperature: 0, signal });
			raw = reply.text;
			parsed = extractJson(raw);
			if (parsed === null) {
				messages.push({ role: 'assistant', content: raw }, { role: 'user', content: 'That was not valid JSON. Reply with the JSON object only.' });
			}
		}
		trace.llm = { model: this.llm.name, attempts, rawOutput: raw.slice(0, 2_000) };
		trace.timings.llmMs = Date.now() - llmStarted;
		trace.timings.totalMs = Date.now() - started;

		if (parsed === null) {
			// Honest degradation: no synthesized answer, but the retrieved messages are still shown.
			const fallback = verifyAnswer({ sources: [...contextMessages.keys()].slice(0, 3).map((id) => ({ id, quote: '' })) }, contextMessages);
			return {
				status: 'unverified',
				answer: 'Языковая модель не вернула разборчивый ответ. Ниже — найденные сообщения, проверьте их самостоятельно.',
				missing: null,
				sources: fallback,
				trace,
			};
		}

		const sources = verifyAnswer(parsed, contextMessages);
		let status = ['full', 'partial', 'none'].includes(parsed.status) ? parsed.status : 'partial';
		let answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
		const missing = typeof parsed.missing === 'string' && parsed.missing.trim() !== '' ? parsed.missing.trim() : null;

		if (status !== 'none' && sources.length === 0) {
			trace.downgraded = 'the answer cites no message that exists in the retrieved context';
			status = 'none';
		}
		if (status === 'none' || answer === '') {
			return { status: 'none', answer: NOT_FOUND_TEXT, missing: null, sources: [], trace };
		}
		if (status === 'full' && missing) status = 'partial';
		return { status, answer, missing, sources, trace };
	}

	/** Messages for the assistant's telegram_search_ads tool: no LLM involved. */
	async search(query, { limit = 5, signal } = {}) {
		if ((await this.store.count()) === 0) throw new NotIndexedError();
		const { selected } = await this.retrieve(query, { topK: limit, signal });
		const items = [];
		for (const hit of selected) {
			for (const message of hit.payload.messages) {
				items.push({
					messageId: message.id,
					author: message.author,
					authorId: message.authorId,
					date: message.date,
					text: message.text.slice(0, 600),
					replyToId: message.replyToId,
					chunkId: hit.id,
					score: Number(hit.score.toFixed(4)),
				});
			}
		}
		return items;
	}

	/** Restores the ORIGINAL (uncleaned) message a chunk was built from. */
	async getOriginalMessage(id) {
		return this.provider.getMessage(String(id));
	}

	async describeIndex() {
		const info = await this.store.info();
		return {
			store: info,
			embedding: { model: this.embedder.name, dimensions: this.embedder.dimensions ?? info.dimensions ?? null, semantic: this.embedder.semantic !== false },
			llm: { model: this.llm.name, kind: this.llm.kind },
			ready: (info.count ?? 0) > 0,
		};
	}
}
