import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
	assertChatDataProvider, ChatDataContractError, collect, createChatDataProvider, InMemoryChatDataProvider,
	JsonlChatDataProvider, MockChatDataProvider, normalizeMessage, TelegramExportProvider, toIsoDate, validateMessage,
} from '../../src/ai/data/index.js';
import { telegramMessageToNormalized } from '../../src/ai/data/providers.js';
import { cleanMessages } from '../../src/ai/rag/cleaning.js';
import { chunkConversation } from '../../src/ai/rag/chunking.js';

const message = (id, overrides = {}) => normalizeMessage({
	id, chatId: 'c', date: `2025-03-01T10:${String(id % 60).padStart(2, '0')}:00Z`, author: { id: '1', name: 'Иван' }, text: `Продам велосипед номер ${id}`, ...overrides,
});

test('normalizeMessage coerces ids to strings and fills optional fields', () => {
	const normalized = normalizeMessage({ id: 9007199254740993n.toString(), chatId: 7, date: 1741000000, author: { name: ' Мария ' }, text: 'x' });
	assert.equal(normalized.id, '9007199254740993');
	assert.equal(normalized.chatId, '7');
	assert.equal(normalized.date, '2025-03-03T11:06:40.000Z');
	assert.equal(normalized.author.name, 'Мария');
	assert.deepEqual(normalized.attachments, []);
	assert.equal(normalized.kind, 'message');
	assert.deepEqual(validateMessage(normalized), []);
});

test('normalizeMessage rejects data that breaks the contract and names every problem', () => {
	assert.throws(() => normalizeMessage({ id: '', chatId: 'c', date: 'not a date', text: 'x', kind: 'weird' }), (error) => {
		assert.ok(error instanceof ChatDataContractError);
		assert.match(error.message, /id must be a non-empty string/);
		assert.match(error.message, /date must be an ISO-8601 string/);
		assert.match(error.message, /kind must be/);
		return true;
	});
	assert.equal(toIsoDate('garbage'), null);
});

test('provider base class: order, filters, resume with afterId, limit, getMessage(s), duplicate ids', async () => {
	const provider = new InMemoryChatDataProvider({
		messages: [message(3), message(1), message(2, { kind: 'service', text: '' })],
	});
	const all = await collect(provider.messages());
	assert.deepEqual(all.map((item) => item.id), ['1', '2', '3']);
	assert.deepEqual((await collect(provider.messages({ kinds: ['message'] }))).map((item) => item.id), ['1', '3']);
	assert.deepEqual((await collect(provider.messages({ afterId: '1' }))).map((item) => item.id), ['2', '3']);
	assert.deepEqual((await collect(provider.messages({ limit: 1 }))).map((item) => item.id), ['1']);
	assert.equal((await provider.getMessage(3)).id, '3');
	assert.equal(await provider.getMessage('404'), null);
	assert.deepEqual((await provider.getMessages(['3', '1'])).map((item) => item.id), ['3', '1']);

	const info = await provider.describe();
	assert.equal(info.messageCount, 3);
	assert.equal(info.schemaVersion, 1);
	assert.ok(info.period.from <= info.period.to);

	const duplicate = new InMemoryChatDataProvider({ messages: [message(1), message(1)] });
	await assert.rejects(() => duplicate.describe(), /Duplicate message id/);
});

test('JSONL provider reads the exchange format, with an optional _meta line', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'jsonl-'));
	try {
		const path = join(dir, 'chat.jsonl');
		const lines = [
			JSON.stringify({ _meta: { title: 'Барахолка', chatId: 'baraholka' } }),
			JSON.stringify(message(1)),
			'',
			JSON.stringify(message(2, { replyToId: '1' })),
		];
		await writeFile(path, lines.join('\n'));
		const provider = new JsonlChatDataProvider({ path, chatId: 'x', title: 'y' });
		const info = await provider.describe();
		assert.equal(info.title, 'Барахолка');
		assert.equal(info.chatId, 'baraholka');
		assert.equal(info.capabilities.replyLinks, true);

		await writeFile(path, '{"id": "1"\nnot json');
		await assert.rejects(() => new JsonlChatDataProvider({ path, chatId: 'x', title: 'y' }).describe(), /Invalid JSON on line 1/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('Telegram Desktop export is mapped to the contract (text entities, reply, media, service)', async () => {
	const base = { chatId: 'c' };
	const withEntities = telegramMessageToNormalized({
		id: 5, type: 'message', date: '2025-03-14T18:22:10', date_unixtime: '1741976530', from: 'Иван', from_id: 'user123',
		text: ['Продам ', { type: 'bold', text: 'велосипед' }, ' ', { type: 'phone', text: '+7 900 000-00-00' }],
		text_entities: [
			{ type: 'plain', text: 'Продам ' }, { type: 'bold', text: 'велосипед' }, { type: 'plain', text: ' ' }, { type: 'phone', text: '+7 900 000-00-00' },
		],
		reply_to_message_id: 4, photo: 'photos/p.jpg',
	}, base);
	assert.equal(withEntities.text, 'Продам велосипед +7 900 000-00-00');
	assert.equal(withEntities.replyToId, '4');
	assert.equal(withEntities.date, '2025-03-14T18:22:10.000Z');
	assert.deepEqual(withEntities.entities.map((entity) => entity.type), ['phone']);
	assert.deepEqual(withEntities.attachments.map((item) => item.type), ['photo']);

	const service = telegramMessageToNormalized({ id: 6, type: 'service', date_unixtime: '1741976600', actor: 'Мария', actor_id: 'user9', action: 'join_group_by_link' }, base);
	assert.equal(service.kind, 'service');
	assert.equal(service.text, '');

	const sticker = telegramMessageToNormalized({ id: 7, type: 'message', date_unixtime: '1741976700', from: 'A', from_id: 'user1', text: '', text_entities: [], media_type: 'sticker', file: 'stickers/s.webp' }, base);
	assert.equal(sticker.attachments[0].type, 'sticker');

	const dir = await mkdtemp(join(tmpdir(), 'tg-'));
	try {
		const path = join(dir, 'result.json');
		await writeFile(path, JSON.stringify({ name: 'ВЯЗЬМА БАРАХОЛКА', type: 'public_supergroup', id: 1, messages: [{ id: 1, type: 'message', date_unixtime: '1741976530', from: 'A', from_id: 'user1', text: 'Привет', text_entities: [{ type: 'plain', text: 'Привет' }] }] }));
		const provider = new TelegramExportProvider({ path, chatId: 'c', title: 't' });
		assert.equal((await provider.describe()).title, 'ВЯЗЬМА БАРАХОЛКА');
		await writeFile(path, '{"nothing": true}');
		await assert.rejects(() => new TelegramExportProvider({ path, chatId: 'c', title: 't' }).describe(), /no "messages" array/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('a module plugged in through CHAT_DATA_MODULE must satisfy the contract', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'mod-'));
	try {
		const good = join(dir, 'good.mjs');
		await writeFile(good, `export async function createChatDataProvider(o) { return { id: 'friend', describe: async () => ({}), messages: async function* () {}, getMessage: async () => null, seen: o }; }`);
		const provider = await createChatDataProvider({ provider: 'module', modulePath: good, chatId: 'c', chatTitle: 'T', path: '' });
		assert.equal(provider.id, 'friend');
		assert.equal(provider.seen.title, 'T');

		const bad = join(dir, 'bad.mjs');
		await writeFile(bad, 'export async function createChatDataProvider() { return { id: "x" }; }');
		await assert.rejects(() => createChatDataProvider({ provider: 'module', modulePath: bad, chatId: 'c', chatTitle: 'T', path: '' }), /describe\(\) is required/);
		assert.throws(() => assertChatDataProvider(null), /must be an object/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('cleaning drops service, empty, noise and duplicate messages and says how many', () => {
	const messages = [
		message(1, { kind: 'service', text: '' }),
		message(2, { text: '' }),
		message(3, { text: '+' }),
		message(4, { text: '👍' }),
		message(5, { text: 'Продам  диван,\u200b цвет серый,   самовывоз!!!!!!!' }),
		message(6, { text: 'Продам диван, цвет серый, самовывоз!' }), // same author, repost
		message(7, { text: 'Цена?', replyToId: '5', author: { id: '2', name: 'Мария' } }),
		message(8, { text: '+', replyToId: '7', author: { id: '3', name: 'Олег' } }), // noise but inside a thread
		message(9, { text: 'Хороший товар', cleaning: { excluded: true, reasons: ['spam'] } }),
	];
	const { messages: kept, report } = cleanMessages(messages);
	assert.deepEqual(kept.map((item) => item.id), ['5', '7', '8']);
	assert.deepEqual(report.dropped, { service: 1, empty: 1, noise: 2, duplicate: 1, provider: 1 });
	assert.equal(report.input, 9);
	assert.equal(report.kept, 3);
	assert.equal(kept[0].text, 'Продам диван, цвет серый, самовывоз!!!');
	assert.equal(kept[0].extra.reposts, 1);
});

test('chunking keeps an ad together with the replies under it and merges same-author bursts', () => {
	const t = (minutes) => `2025-03-01T10:${String(minutes).padStart(2, '0')}:00Z`;
	const ad = message(10, { date: t(0), text: 'Продам коляску Tutis, цвет серый.' });
	const price = message(11, { date: t(1), text: 'Цена 7000 руб.' }); // same author 1 min later: same ad
	const ask = message(12, { date: t(5), text: 'Цена?', replyToId: '10', author: { id: '2', name: 'Мария' } });
	const answer = message(13, { date: t(6), text: '7000', replyToId: '12' });
	const other = message(14, { date: t(30), text: 'Куплю самокат', author: { id: '3', name: 'Олег' } });

	const { chunks, stats } = chunkConversation([other, answer, ask, price, ad]);
	assert.equal(chunks.length, 3);
	const thread = chunks.find((chunk) => chunk.messageIds.includes('12'));
	assert.deepEqual(thread.messageIds, ['10', '12', '13']);
	assert.equal(thread.rootMessageId, '10');
	assert.match(thread.text, /^2025-03-01\nИван: Продам коляску/);
	assert.match(thread.text, /Мария \(ответ\): Цена\?/);
	assert.deepEqual(chunks.find((chunk) => chunk.messageIds.includes('11')).messageIds, ['11']);
	assert.equal(stats.chunks, 3);
});

test('a long thread is split on message boundaries, each part repeats the root and overlaps by one message', () => {
	const root = message(100, { text: 'Продам гараж. '.repeat(40) });
	const replies = Array.from({ length: 12 }, (_, i) => message(101 + i, {
		date: `2025-03-01T11:${String(i).padStart(2, '0')}:00Z`, replyToId: '100', author: { id: String(50 + i), name: `Покупатель ${i}` }, text: `Вопрос номер ${i}: ${'интересно, расскажите подробнее '.repeat(3)}`,
	}));
	const { chunks } = chunkConversation([root, ...replies], { maxChars: 700, rootHeaderChars: 80 });
	assert.ok(chunks.length > 1);
	for (const chunk of chunks) {
		assert.equal(chunk.messageIds[0], '100');
		assert.ok(chunk.meta.parts === chunks.length);
		assert.match(chunk.text, /Иван: Продам гараж\. .*…/); // header shortened in the text...
		assert.equal(chunk.messages[0].text, root.text); // ...but the snapshot keeps the verbatim original
	}
	const first = chunks[0].messageIds.at(-1);
	assert.equal(chunks[1].messageIds[1], first);
});

test('chunk ids are deterministic and change with the content', () => {
	const input = [message(1), message(2, { replyToId: '1' })];
	const a = chunkConversation(input).chunks[0].id;
	const b = chunkConversation(input).chunks[0].id;
	const c = chunkConversation([message(1)]).chunks[0].id;
	assert.equal(a, b);
	assert.notEqual(a, c);
});

test('the mock chat is deterministic and contains every situation the pipeline must handle', async () => {
	const first = await collect(new MockChatDataProvider({ count: 200 }).messages());
	const second = await collect(new MockChatDataProvider({ count: 200 }).messages());
	assert.deepEqual(first, second);
	assert.ok(first.some((item) => item.kind === 'service'));
	assert.ok(first.some((item) => item.replyToId));
	assert.ok(first.some((item) => item.text === '' && item.attachments.length > 0));
});
