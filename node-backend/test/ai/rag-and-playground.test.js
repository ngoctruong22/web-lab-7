import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { InMemoryChatDataProvider } from '../../src/ai/data/index.js';
import { MockProvider } from '../../src/ai/llm/index.js';
import { PlaygroundService, resolveSceneArguments } from '../../src/ai/playground/playground-service.js';
import { normalizeScene } from '../../src/ai/playground/scene.js';
import { guessTemplate, listTemplates, TEMPLATES, buildFromTemplate } from '../../src/ai/playground/templates.js';
import { HashingEmbedder } from '../../src/ai/rag/embeddings/index.js';
import { IndexingPipeline } from '../../src/ai/rag/indexer.js';
import { NOT_FOUND_TEXT } from '../../src/ai/rag/prompts.js';
import { NotIndexedError, RagService, selectContext, verifyAnswer } from '../../src/ai/rag/rag-service.js';
import { LocalVectorStore } from '../../src/ai/rag/vector-store/index.js';
import { ScriptedLlm, text } from './helpers.js';

let dir;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), 'rag-'));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

const msg = (id, author, body, extra = {}) => ({
	id, chatId: 'c', date: `2025-02-0${(Number(id) % 8) + 1}T10:00:00Z`, author: { id: author, name: author }, text: body, ...extra,
});

const MESSAGES = [
	msg('1', 'Иван', 'Продам горный велосипед Stels Navigator, колёса 26 дюймов, рама алюминий. Цена 9500 руб.'),
	msg('2', 'Мария', 'Цена?', { replyToId: '1' }),
	msg('3', 'Иван', '9500, торг возможен', { replyToId: '2' }),
	msg('4', 'Ольга', 'Продаю детскую коляску Tutis серого цвета, состояние отличное.'),
	msg('5', 'Павел', 'Отдам щенков лабрадора в добрые руки, возраст 2 месяца.'),
];

async function indexedRag(llm, name = 'rag') {
	const store = new LocalVectorStore({ dir: join(dir, `${name}-${Math.random().toString(36).slice(2)}`) });
	const provider = new InMemoryChatDataProvider({ messages: MESSAGES });
	const embedder = new HashingEmbedder();
	await new IndexingPipeline({ provider, embedder, store, chunking: {}, batchSize: 10 }).run({});
	const rag = new RagService({ provider, embedder, store, llm, settings: { topK: 4, minScore: 0.15, relativeCutoff: 0.5, contextMaxChars: 4000 }, chatTitle: 'Барахолка' });
	return { rag, store };
}

const reply = (payload) => async () => [text(typeof payload === 'string' ? payload : JSON.stringify(payload))];

test('selectContext applies the score floor, the relative cutoff, topK and the character budget', () => {
	const hit = (id, score, size = 100) => ({ id, score, payload: { text: 'x'.repeat(size) } });
	const settings = { topK: 3, minScore: 0.3, relativeCutoff: 0.7, maxChars: 1000 };
	assert.deepEqual(selectContext([hit('a', 0.2)], settings), []);
	assert.deepEqual(selectContext([hit('a', 0.9), hit('b', 0.5), hit('c', 0.7)], settings).map((item) => item.id), ['a', 'c']);
	assert.equal(selectContext([hit('a', 0.9), hit('b', 0.89), hit('c', 0.88), hit('d', 0.87)], settings).length, 3);
	assert.deepEqual(selectContext([hit('a', 0.9, 700), hit('b', 0.89, 900), hit('c', 0.88, 100)], settings).map((item) => item.id), ['a', 'c']);
});

test('verifyAnswer keeps only cited messages that really were in the context and checks the quotes', () => {
	const context = new Map([['1', { id: '1', author: 'Иван', authorId: '1', date: 'd', text: 'Цена 9500 руб.  Торг', replyToId: null, chunkId: 'c1', score: 0.8 }]]);
	const sources = verifyAnswer({ sources: [
		{ id: '1', quote: 'цена 9500 руб.' },
		{ id: '1', quote: 'duplicate id is ignored' },
		{ id: '999', quote: 'a message that was never retrieved' },
		{ id: '1' },
	] }, context);
	assert.equal(sources.length, 1);
	assert.equal(sources[0].quoteVerified, true);
	assert.equal(sources[0].quote, 'цена 9500 руб.');

	const invented = verifyAnswer({ sources: [{ id: '1', quote: 'Цена 15000 руб.' }] }, context);
	assert.equal(invented[0].quoteVerified, false);
	assert.equal(invented[0].quote, 'Цена 9500 руб. Торг'); // replaced by what the message really says
});

test('ask: a supported answer comes with verified sources (quote, author, date, id)', async () => {
	const llm = new ScriptedLlm(reply({
		status: 'full', answer: 'Иван продаёт Stels Navigator за 9500 руб.', missing: null,
		sources: [{ id: '1', quote: 'Цена 9500 руб.' }, { id: '3', quote: '9500, торг возможен' }],
	}));
	const { rag } = await indexedRag(llm);
	const result = await rag.ask('Сколько стоит горный велосипед Stels?');
	assert.equal(result.status, 'full');
	assert.deepEqual(result.sources.map((source) => source.messageId), ['1', '3']);
	const [first] = result.sources;
	assert.equal(first.author, 'Иван');
	assert.match(first.date, /^2025-02-/);
	assert.equal(first.quoteVerified, true);
	assert.ok(first.chunkId && first.score > 0);
	// what the model received: numbered fragments with message ids, and the question
	const prompt = llm.calls[0].messages.at(-1).content;
	assert.match(prompt, /QUESTION: Сколько стоит/);
	assert.match(prompt, /\[msg 1 \| 2025-02-02 10:00 \| Иван\]/);
	assert.match(prompt, /\[msg 3 .*reply to 2\]/);
	assert.ok(result.trace.retrieval.selectedChunkIds.length >= 1);
	assert.ok(result.trace.timings.totalMs >= 0);
});

test('ask: partial support lists what is missing instead of inventing it', async () => {
	const { rag } = await indexedRag(new ScriptedLlm(reply({
		status: 'partial', answer: 'Коляска Tutis серая, состояние отличное.', missing: 'В объявлении нет цены.', sources: [{ id: '4', quote: 'состояние отличное' }],
	})));
	const result = await rag.ask('Какая цена у серой коляски Tutis?');
	assert.equal(result.status, 'partial');
	assert.equal(result.missing, 'В объявлении нет цены.');
	assert.equal(result.sources[0].messageId, '4');
});

test('ask: "full" is downgraded to "partial" when the model also reports missing data', async () => {
	const { rag } = await indexedRag(new ScriptedLlm(reply({ status: 'full', answer: 'Коляска есть.', missing: 'цена', sources: [{ id: '4', quote: 'Tutis' }] })));
	assert.equal((await rag.ask('коляска Tutis цена')).status, 'partial');
});

test('ask: nothing relevant means "no confirmation" and the model is not even called', async () => {
	const llm = new ScriptedLlm(reply('should not be used'));
	const { rag } = await indexedRag(llm);
	const result = await rag.ask('quantum chromodynamics lagrangian');
	assert.equal(result.status, 'none');
	assert.equal(result.answer, NOT_FOUND_TEXT);
	assert.deepEqual(result.sources, []);
	assert.equal(llm.calls.length, 0);
});

test('ask: a model that cites a message it was never shown, or nothing, cannot produce a confident answer', async () => {
	const { rag } = await indexedRag(new ScriptedLlm(reply({ status: 'full', answer: 'Велосипед стоит 100 руб.', sources: [{ id: '4242', quote: 'велосипед 100 руб.' }] })));
	const result = await rag.ask('Продам горный велосипед Stels');
	assert.equal(result.status, 'none');
	assert.deepEqual(result.sources, []);
	assert.match(result.trace.downgraded, /no message that exists/);

	const { rag: rag2 } = await indexedRag(new ScriptedLlm(reply({ status: 'none', answer: '', sources: [] })));
	assert.equal((await rag2.ask('Продам горный велосипед Stels')).status, 'none');
});

test('ask: unparsable output is retried once, then reported honestly with the retrieved messages', async () => {
	const llm = new ScriptedLlm(reply('Конечно! Вот ответ без JSON'));
	const { rag } = await indexedRag(llm);
	const result = await rag.ask('Продам горный велосипед Stels');
	assert.equal(llm.calls.length, 2);
	assert.equal(result.status, 'unverified');
	assert.ok(result.sources.length > 0);
	assert.match(result.trace.llm.rawOutput, /Конечно/);

	const fenced = new ScriptedLlm(async () => [text('```json\n{"status":"full","answer":"ok","sources":[{"id":"1","quote":"Stels"}]}\n```')]);
	const { rag: rag2 } = await indexedRag(fenced);
	assert.equal((await rag2.ask('горный велосипед Stels')).status, 'full');
});

test('ask: validates the question and refuses to answer from an empty index', async () => {
	const { rag } = await indexedRag(new ScriptedLlm(reply('{}')));
	await assert.rejects(() => rag.ask(' '), /empty/);
	await assert.rejects(() => rag.ask('x'.repeat(501)), /longer than/);
	const empty = new RagService({ provider: {}, embedder: new HashingEmbedder(), store: new LocalVectorStore({ dir: join(dir, 'empty') }), llm: new MockProvider(), settings: {}, chatTitle: 't' });
	await assert.rejects(() => empty.ask('что-нибудь'), NotIndexedError);
});

test('a chunk is traced back to the original message; the mock model answers extractively', async () => {
	const { rag } = await indexedRag(new MockProvider());
	const result = await rag.ask('горный велосипед Stels Navigator');
	assert.equal(result.status, 'full');
	assert.match(result.answer, /^\[mock\]/);
	const original = await rag.getOriginalMessage(result.sources[0].messageId);
	assert.equal(original.id, result.sources[0].messageId);
	assert.equal(await rag.getOriginalMessage('nope'), null);
});

// ------------------------------------------------------------------ playground

test('every template builds a valid scene with defaults and with hostile params', () => {
	for (const id of Object.keys(TEMPLATES)) {
		for (const params of [{}, { color: 'javascript:alert(1)', count: 9999, text: 'x'.repeat(500), dots: -4, planets: 'many', drops: 1e9 }]) {
			const built = buildFromTemplate(id, params);
			const normalized = normalizeScene(built.scene);
			assert.ok(normalized.ok, `${id}: ${normalized.errors?.join('; ')}`);
			assert.ok(normalized.scene.objects.length <= 60);
		}
	}
	assert.equal(listTemplates().length, Object.keys(TEMPLATES).length);
});

test('normalizeScene clamps what is repairable and reports what is not, with paths', () => {
	const repaired = normalizeScene({
		stage: { width: 99999, background: 'url(http://evil)' },
		objects: [{ type: 'circle', x: '100', y: 50, r: '30', style: { fill: '#f00', opacity: 7 }, animations: [{ effect: 'spin' }] }],
	});
	assert.equal(repaired.ok, false);
	assert.match(repaired.errors.join('\n'), /stage\.background: "url\(http:\/\/evil\)" is not a color/);

	const ok = normalizeScene({ stage: { width: 99999 }, objects: [{ type: 'circle', x: '100', y: 50, r: '30', style: { fill: '#f00', opacity: 7 } }] });
	assert.equal(ok.ok, true);
	assert.equal(ok.scene.stage.width, 1600);
	assert.equal(ok.scene.objects[0].x, 100);
	assert.equal(ok.scene.objects[0].style.opacity, 1);

	const bad = normalizeScene({ objects: [
		{ type: 'sprite', x: 0, y: 0 },
		{ type: 'circle', x: 1, y: 1 },
		{ type: 'path', x: 0, y: 0, d: 'M 0 0 <script>' },
		{ type: 'rect', x: 0, y: 0, width: 5, height: 5, animations: [{ frames: [{ x: 1 }] }, { effect: 'teleport' }, { effect: 'spin', frames: [{}, {}] }] },
	] });
	assert.equal(bad.ok, false);
	const errors = bad.errors.join('\n');
	assert.match(errors, /objects\[0\]\.type: "sprite" is not one of/);
	assert.match(errors, /objects\[1\]\.r: is required/);
	assert.match(errors, /objects\[2\]\.d: must be SVG path data/);
	assert.match(errors, /animations\[0\]\.frames: needs at least 2 frames/);
	assert.match(errors, /unknown preset "teleport"/);

	// a preset and keyframes together are repaired in favour of the keyframes instead of being rejected
	const conflict = normalizeScene({ objects: [{ type: 'rect', x: 0, y: 0, width: 5, height: 5, animations: [{ effect: 'spin', frames: [{ rotate: 0 }, { rotate: 90 }] }] }] });
	assert.equal(conflict.ok, true);
	assert.equal(conflict.scene.objects[0].animations[0].effect, undefined);
	assert.equal(conflict.scene.objects[0].animations[0].frames.length, 2);

	assert.equal(normalizeScene({ objects: [] }).ok, false);
	assert.equal(normalizeScene(null).ok, false);
});

test('normalizeScene enforces limits (objects, nesting) and makes ids unique', () => {
	const many = { objects: Array.from({ length: 61 }, (_, i) => ({ type: 'circle', id: 'same', x: i, y: 0, r: 5 })) };
	assert.match(normalizeScene(many).errors.join('\n'), /too many objects/);

	let nested = { type: 'circle', x: 0, y: 0, r: 5 };
	for (let i = 0; i < 8; i += 1) nested = { type: 'group', x: 0, y: 0, children: [nested] };
	assert.match(normalizeScene({ objects: [nested] }).errors.join('\n'), /nested 6 levels/);

	const twins = normalizeScene({ objects: [{ type: 'circle', id: 'a', x: 0, y: 0, r: 5 }, { type: 'circle', id: 'a', x: 5, y: 0, r: 5 }] });
	assert.equal(new Set(twins.scene.objects.map((object) => object.id)).size, 2);
});

test('a group turns around its x,y (documented pivot) unless it has an explicit pivot', () => {
	const child = { type: 'circle', x: 460, y: 225, r: 8 };
	const result = normalizeScene({ objects: [
		{ type: 'group', id: 'implicit', x: 400, y: 225, children: [child] },
		{ type: 'group', id: 'explicit', x: 1, y: 2, pivot: { x: 300, y: 100 }, children: [child] },
		{ type: 'group', id: 'none', children: [child] },
	] });
	const byId = Object.fromEntries(result.scene.objects.map((object) => [object.id, object]));
	assert.deepEqual(byId.implicit.pivot, { x: 400, y: 225 });
	assert.deepEqual(byId.explicit.pivot, { x: 300, y: 100 });
	assert.equal(byId.none.pivot, undefined);
});

test('playground: the model gets the schema and the one-shot examples, and exactly one user message', async () => {
	const llm = new ScriptedLlm(async () => [{ type: 'tool_calls', calls: [{ name: 'build_scene', arguments: { template: 'wave', params: { dots: 7 } } }] }]);
	const outcome = await new PlaygroundService({ llm }).generate('  волна   из точек ');
	assert.equal(outcome.source, 'template');
	assert.equal(outcome.template, 'wave');
	assert.equal(outcome.scene.objects.length, 7);
	const [system, user] = llm.calls[0].messages;
	assert.equal(llm.calls[0].messages.length, 2); // stateless: no history
	assert.equal(user.content, 'волна из точек');
	assert.match(system.content, /SCENE SCHEMA/);
	assert.match(system.content, /EXAMPLE 1/);
	assert.match(system.content, /EXAMPLE 2/);
	assert.match(system.content, /bouncing-ball: /);
	assert.equal(llm.calls[0].tools[0].name, 'build_scene');
});

test('playground: invalid model output is sent back with the exact errors and repaired on retry', async () => {
	const llm = new ScriptedLlm(async (request, call) => call === 1
		? [{ type: 'tool_calls', calls: [{ name: 'build_scene', arguments: { scene: { objects: [{ type: 'circle', x: 1, y: 1 }] } } }] }]
		: [{ type: 'tool_calls', calls: [{ name: 'build_scene', arguments: { scene: { objects: [{ type: 'circle', x: 1, y: 1, r: 20, animations: [{ effect: 'pulse' }] }] } } }] }]);
	const outcome = await new PlaygroundService({ llm }).generate('a circle');
	assert.equal(outcome.source, 'scene');
	assert.equal(outcome.attempts, 2);
	const feedback = llm.calls[1].messages.at(-1);
	assert.equal(feedback.role, 'tool');
	assert.match(feedback.content, /objects\[0\]\.r: is required/);
});

test('playground: JSON in plain text is accepted; hopeless output falls back to a keyword template', async () => {
	const inText = new ScriptedLlm(async () => [text('Here you go: {"template":"spinner","params":{"dots":6}}')]);
	assert.equal((await new PlaygroundService({ llm: inText }).generate('loader')).template, 'spinner');

	const hopeless = new ScriptedLlm(async () => [text('I cannot do that.')]);
	const fallback = await new PlaygroundService({ llm: hopeless }).generate('красный дождь');
	assert.equal(fallback.source, 'fallback');
	assert.equal(fallback.template, 'rain');
	assert.ok(fallback.notes.length > 0);

	const down = { name: 'down', chat: async function* () { throw new Error('connection refused'); } };
	assert.equal((await new PlaygroundService({ llm: down }).generate('heart')).source, 'fallback');

	await assert.rejects(() => new PlaygroundService({ llm: hopeless }).generate('  '), /Describe what to animate/);
	assert.equal(resolveSceneArguments({ template: 'nope' }).ok, false);
});

test('keyword routing understands Russian, English and Vietnamese', () => {
	assert.equal(guessTemplate('3 красных шара').template, 'bouncing-ball');
	assert.equal(guessTemplate('solar system with 5 planets').params.planets, 5);
	assert.equal(guessTemplate('quả bóng nảy').template, 'bouncing-ball');
	assert.equal(guessTemplate('mưa').template, 'rain');
	assert.equal(guessTemplate('напиши «Привет»').params.text, 'Привет');
});
