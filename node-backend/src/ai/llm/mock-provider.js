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


const COLOR_WORDS = [
	[/красн|(?<!\p{L})red(?!\p{L})|(?<!\p{L})đỏ(?!\p{L})/iu, 'red'],
	[/син|голуб|(?<!\p{L})blue(?!\p{L})|xanh dương/iu, 'blue'],
	[/зел[её]н|(?<!\p{L})green(?!\p{L})|xanh lá/iu, 'green'],
	[/ж[её]лт|(?<!\p{L})yellow(?!\p{L})|(?<!\p{L})vàng(?!\p{L})/iu, 'yellow'],
	[/оранж|(?<!\p{L})orange(?!\p{L})|(?<!\p{L})cam(?!\p{L})/iu, 'orange'],
	[/фиолет|(?<!\p{L})purple(?!\p{L})|(?<!\p{L})tím(?!\p{L})/iu, 'purple'],
	[/розов|(?<!\p{L})pink(?!\p{L})|(?<!\p{L})hồng(?!\p{L})/iu, 'pink'],
	[/ч[её]рн|(?<!\p{L})black(?!\p{L})|(?<!\p{L})đen(?!\p{L})/iu, 'black'],
	[/(?<!\p{L})бел|(?<!\p{L})white(?!\p{L})|(?<!\p{L})trắng(?!\p{L})/iu, 'white'],
	[/(?<!\p{L})teal(?!\p{L})/iu, 'teal'],
	[/(?<!\p{L})navy(?!\p{L})/iu, 'navy'],
];

function pickColor(text) {
	const hex = /#[0-9a-f]{3,8}\b/i.exec(text);
	if (hex) return hex[0];
	return COLOR_WORDS.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

function snowScene() {
	const objects = Array.from({ length: 14 }, (_, i) => ({
		type: 'circle', x: 40 + i * 70, y: -20, r: 8 + (i % 3) * 4, style: { fill: '#ffffff', opacity: 0.9 },
		animations: [{ frames: [{ y: 0 }, { y: 1060, x: i % 2 ? 30 : -30 }], duration: 5000 + (i % 4) * 700, delay: i * 250, iterations: 'infinite', easing: 'linear' }],
	}));
	return JSON.stringify({ title: 'Snow', stage: { width: 1000, height: 1000 }, objects });
}

/** What a (very simple) model would do: picks a skill and a command from keywords. Only the test double does this. */
function planCommand(text) {
	const lower = text.toLowerCase();
	const color = pickColor(lower);
	const has = (pattern) => pattern.test(lower);

	if (has(/сними|эффект поверх|поверх экрана|overlay|снег|tuyết|конфетти|confetti|салют|fireworks|pháo hoa|листопад|toàn màn hình/)) {
		return has(/убери|выключи|off|tắt|remove/) && !has(/снег|tuyết|snow/) ? { skill: 'overlay', command: 'overlay off' } : { skill: 'overlay', command: `overlay json ${snowScene()} --ttl 12` };
	}
	if (has(/тёмн|темн|dark|tối|ночн|night/) && has(/тем|режим|тема|theme|mode|nền|giao diện|chế độ|приложение|app|интерфейс/)) return { skill: 'appearance', command: 'appearance theme dark' };
	if (has(/светл|\blight\b|sáng/) && has(/тем|режим|theme|mode|nền|giao diện|chế độ/)) return { skill: 'appearance', command: 'appearance theme light' };
	if (has(/шапк|header|tiêu đề|thanh trên/) && color) return { skill: 'appearance', command: `appearance header ${color}` };
	if (has(/фон|background|nền/) && color) return { skill: 'appearance', command: `appearance background ${color}` };
	if (has(/акцент|accent|chủ đạo/) && color) return { skill: 'appearance', command: `appearance accent ${color}` };
	if (has(/сброс|reset|đặt lại/) && has(/оформ|вид|giao diện|appearance|look/)) return { skill: 'appearance', command: 'appearance reset' };
	if (has(/крупн|больше шрифт|bigger|larger|lớn hơn|phóng to|to hơn/)) return { skill: 'appearance', command: 'appearance font +10' };
	if (has(/мельч|smaller|nhỏ hơn|thu nhỏ/)) return { skill: 'appearance', command: 'appearance font -10' };
	if (has(/чат|chat|khung/) && has(/закр|close|đóng|скрой|hide/)) return { skill: 'layout', command: 'layout chat close' };
	if (has(/чат|chat|khung/) && has(/открой|open|mở/)) return { skill: 'layout', command: 'layout chat open' };
	if (has(/чат|chat|khung/) && has(/развер|maximi|phóng/)) return { skill: 'layout', command: 'layout chat maximize' };
	const width = /(\d{3})\s*(?:px|пикс)/.exec(lower);
	if (width && has(/чат|chat|khung|ширин|width|rộng/)) return { skill: 'layout', command: `layout chat width ${width[1]}` };
	const page = /(rag|playground|students|profile|студент|профиль|sinh viên|hồ sơ)/.exec(lower);
	if (page && has(/перейд|открой стр|go to|open the|chuyển|mở trang|trang/)) {
		const path = { студент: 'students', 'sinh viên': 'students', профиль: 'profile', 'hồ sơ': 'profile' }[page[1]] ?? page[1];
		return { skill: 'layout', command: `layout go /${path}` };
	}
	if (has(/документац|руководств|как запустить|как настро|how to|how do i|readme|guide|hướng dẫn|tài liệu|cách chạy/)) return { skill: 'docs', command: `docs search ${text.slice(0, 160)}` };
	if (has(/кто я|who am i|tôi là ai|моя роль/)) return { skill: 'system', command: 'system whoami' };
	if (has(/нарисуй|анимир|анимаци|scene|сцен|мяч|шар|дожд|сердц|светофор|волн|планет|bóng|mưa|vẽ|cảnh|trái tim/)) {
		const guess = guessTemplate(text);
		const flags = Object.entries(guess.params).map(([key, value]) => `--${key} ${JSON.stringify(String(value))}`).join(' ');
		return { skill: 'scene', command: `scene template ${guess.template} ${flags}`.trim() };
	}
	const group = /\b[A-Za-zА-Яа-я]\d{4}\b/.exec(text)?.[0];
	if (has(/сколько|how many|count|bao nhiêu|количеств/)) return { skill: 'students', command: `students count${group ? ` --group ${group}` : ''}` };
	if (has(/статист|stats|thống kê|распредел/)) return { skill: 'students', command: `students stats ${has(/общежит|dorm|ký túc/) ? 'dorm' : 'group'}` };
	if (has(/список|list|danh sách|покажи/)) return { skill: 'students', command: 'students list --limit 5' };
	if (has(/найд|search|tìm|поиск/)) return { skill: 'students', command: `students find ${text.replace(/^.*?(найди|найти|search|tìm|поиск)\s*/i, '').trim().slice(0, 80) || text}` };
	if (has(/барахолк|объявлен|продам|продаётся|продается|telegram|куплю|rao vặt/)) return { skill: 'ads', command: `ads search ${text.slice(0, 160)}` };
	return null;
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

		if (toolNames.includes('cli')) {
			const step = this.#agentStep(messages);
			if (step.command) yield { type: 'tool_calls', calls: [{ name: 'cli', arguments: { command: step.command } }] };
			else yield { type: 'delta', text: step.text };
			yield { type: 'done', stats: {} };
			return;
		}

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

	/** The cli protocol: round 1 `use <skill>` (like a careful model), round 2 the command, round 3 the answer. */
	#agentStep(messages) {
		const last = messages[messages.length - 1];
		const question = [...messages].reverse().find((message) => message.role === 'user')?.content ?? '';
		if (last?.role === 'tool') {
			if (last.content.startsWith('Active skill:')) {
				const plan = planCommand(question);
				return plan ? { command: plan.command } : { text: '[mock] Не знаю, какую команду выполнить.' };
			}
			const output = last.content.length > 500 ? `${last.content.slice(0, 500)}…` : last.content;
			return { text: `[mock] ${output}` };
		}
		const plan = planCommand(question);
		if (!plan) return { text: `[mock] LLM_PROVIDER=mock: настоящая модель не подключена. Вы написали: «${question.slice(0, 200)}»` };
		const system = messages[0]?.content ?? '';
		return system.includes('Active skill:') ? { command: plan.command } : { command: `use ${plan.skill}` };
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
