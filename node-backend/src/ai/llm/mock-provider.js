import { guessTemplate } from '../playground/templates.js';

/**
 * Offline stand-in for the language model (LLM_PROVIDER=mock). It is NOT an LLM: it follows simple
 * keyword rules so the whole flow (tool calls, RAG citations, playground) can be exercised and tested
 * without Ollama. Answers it writes are prefixed with "[mock]" so nobody mistakes them for model output.
 *
 * Mode is detected from the request: tools contain `build_scene` -> playground; a JSON `format` -> RAG answer;
 * otherwise the student assistant.
 */
const STOP = new Set(['что', 'как', 'где', 'есть', 'ли', 'для', 'или', 'the', 'and', 'какая', 'какой', 'сколько', 'стоит', 'цена', 'продается', 'продаётся']);

function words(text) {
	return (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
		.filter((word) => !STOP.has(word))
		.map((word) => word.slice(0, 5));
}

function parseContext(text) {
	const messages = [];
	let current = null;
	for (const line of text.split('\n')) {
		const match = /^\[msg (\S+) \| ([^|]*) \| ([^\]]*)\] ?(.*)$/.exec(line);
		if (match) {
			current = { id: match[1], date: match[2].trim(), author: match[3].trim(), text: match[4] };
			messages.push(current);
		} else if (current && !line.startsWith('### ')) {
			current.text += `\n${line}`;
		}
	}
	return messages;
}

function lastUserMessage(messages) {
	return [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';
}

export class MockProvider {
	constructor() {
		this.kind = 'mock';
		this.model = 'mock';
	}

	get name() {
		return 'mock';
	}

	async health() {
		return { ok: true, detail: 'mock provider (no real language model)' };
	}

	async *chat({ messages, tools, format }) {
		const toolNames = (tools ?? []).map((tool) => tool.name);

		if (toolNames.includes('build_scene')) {
			const prompt = lastUserMessage(messages);
			const guess = guessTemplate(prompt);
			yield { type: 'tool_calls', calls: [{ name: 'build_scene', arguments: { template: guess.template, params: guess.params } }] };
			yield { type: 'done', stats: {} };
			return;
		}

		if (format) {
			yield { type: 'delta', text: JSON.stringify(this.#ragAnswer(lastUserMessage(messages))) };
			yield { type: 'done', stats: {} };
			return;
		}

		const last = messages[messages.length - 1];
		if (last?.role === 'tool') {
			const data = last.content.length > 600 ? `${last.content.slice(0, 600)}…` : last.content;
			yield { type: 'delta', text: `[mock] Результат запроса ${last.name}: ${data}` };
			yield { type: 'done', stats: {} };
			return;
		}

		const text = lastUserMessage(messages);
		const lower = text.toLowerCase();
		const call = (name, args) => ({ type: 'tool_calls', calls: [{ name, arguments: args }] });

		if (toolNames.includes('students_count') && /сколько|how many|count|bao nhiêu|количеств/.test(lower)) {
			yield call('students_count', {});
		} else if (toolNames.includes('students_stats') && /статист|stats|thống kê|распредел/.test(lower)) {
			yield call('students_stats', { groupBy: /общежит|dorm|ký túc/.test(lower) ? 'dormitoryNumber' : 'groupName' });
		} else if (toolNames.includes('students_list') && /список|list|danh sách|покажи/.test(lower)) {
			yield call('students_list', { size: 5 });
		} else if (toolNames.includes('students_search') && /найд|search|tìm|поиск/.test(lower)) {
			const query = text.replace(/^.*?(найди|найти|search|tìm|поиск)\s*/i, '').trim() || text;
			yield call('students_search', { query: query.slice(0, 80) });
		} else if (toolNames.includes('telegram_search_ads') && /барахолк|объявлен|продам|продаётся|продается|telegram|куплю/.test(lower)) {
			yield call('telegram_search_ads', { query: text.slice(0, 200) });
		} else {
			yield { type: 'delta', text: `[mock] LLM_PROVIDER=mock: настоящая модель не подключена. Вы написали: «${text.slice(0, 200)}»` };
		}
		yield { type: 'done', stats: {} };
	}

	#ragAnswer(prompt) {
		const [questionPart, contextPart = ''] = prompt.split('<<CONTEXT>>');
		const question = questionPart.replace(/^.*?QUESTION:\s*/s, '');
		const wanted = new Set(words(question));
		const candidates = parseContext(contextPart)
			.map((message) => ({ message, score: words(message.text).filter((word) => wanted.has(word)).length }))
			.filter((item) => item.score > 0)
			.sort((a, b) => b.score - a.score);
		if (candidates.length === 0) {
			return { status: 'none', answer: '', missing: null, sources: [] };
		}
		const best = candidates[0].message;
		const quote = best.text.split('\n')[0].slice(0, 160);
		return {
			status: 'full',
			answer: `[mock] ${best.author} (${best.date.slice(0, 10)}): ${quote}`,
			missing: null,
			sources: [{ id: best.id, quote }],
		};
	}
}
