import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { promisify } from 'node:util';
import { loadAiConfig } from '../../src/ai/config.js';
import { JsonlChatDataProvider } from '../../src/ai/data/index.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { collect, createChatDataProvider, validateMessage } from '../../src/ai/data/index.js';
import { ExportShapeError, streamChatExport, telegramMessageToNormalized, TelegramExportProvider } from '../../src/ai/data/telegram/index.js';
import { cleanMessages } from '../../src/ai/rag/cleaning.js';
import { chunkConversation } from '../../src/ai/rag/chunking.js';
import { HashingEmbedder } from '../../src/ai/rag/embeddings/index.js';
import { IndexingPipeline } from '../../src/ai/rag/indexer.js';
import { RagService } from '../../src/ai/rag/rag-service.js';
import { LocalVectorStore } from '../../src/ai/rag/vector-store/index.js';
import { MockProvider } from '../../src/ai/llm/index.js';

const SAMPLE = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'telegram-chat-sample.json');
let dir;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), 'tg-'));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

const provider = (extra = {}) => new TelegramExportProvider({ path: SAMPLE, chatId: 'proj', title: 'fallback title', ...extra });
const load = async (instance) => Object.fromEntries((await collect(instance.messages())).map((message) => [message.id, message]));

test('every message of the sample satisfies the contract; header and period come from the file', async () => {
	const instance = provider();
	const info = await instance.describe();
	assert.equal(info.title, 'Dự Án Bot & AI 2026'); // the file's name wins over the configured title
	assert.equal(info.chatId, 'proj');
	assert.equal(info.source, 'telegram-export');
	assert.equal(info.messageCount, 10);
	assert.equal(info.extra.telegram.id, 2026888999);
	assert.equal(info.capabilities.replyLinks, true);
	for (const message of Object.values(await load(instance))) assert.deepEqual(validateMessage(message), []);
});

test('text: flattened from the entities; links keep their address; formatting is dropped; entities are typed', async () => {
	const messages = await load(provider());
	const message = messages['3'];
	assert.equal(message.text, 'Đã check xong @hoangnam, phần text_entities chạy chuẩn với hàm parseMessages(). Chi tiết xem tại tài liệu gốc (https://telegram.org).');
	assert.deepEqual(message.entities, [
		{ type: 'mention', text: '@hoangnam', href: null },
		{ type: 'other', text: 'parseMessages()', href: null }, // code
		{ type: 'url', text: 'tài liệu gốc', href: 'https://telegram.org' },
	]); // the bold part is formatting only: not an entity
	assert.equal(message.replyToId, '2');
	assert.equal(message.editedAt, '2025-12-20T05:06:15.000Z');
	assert.deepEqual(message.extra.reactions, [{ emoji: '🔥', count: 2 }]);

	const plain = await load(provider({ inlineLinks: false }));
	assert.match(plain['3'].text, /tài liệu gốc\.$/);
});

test('attachments, forwards, stickers, voice, files', async () => {
	const messages = await load(provider());
	assert.equal(messages['4'].forwardedFrom, 'Vietnam Tech Insider');
	assert.deepEqual(messages['4'].attachments, [{ type: 'photo', name: 'photos/photo_1@20-12-2026_08-10-30.jpg', sizeBytes: 245890, mimeType: null }]);
	assert.equal(messages['4'].text, 'Mô hình luồng xử lý dữ liệu mới'); // caption

	assert.equal(messages['5'].text, '');
	assert.deepEqual(messages['5'].attachments.map((item) => [item.type, item.mimeType, item.sizeBytes]), [['voice', 'audio/ogg', 48210]]);
	assert.equal(messages['5'].extra.durationSeconds, 14);

	assert.equal(messages['6'].attachments[0].type, 'sticker');
	assert.equal(messages['6'].extra.stickerEmoji, '👌');

	assert.deepEqual(messages['7'].attachments, [{ type: 'document', name: 'schema_v2.json', mimeType: 'application/json', sizeBytes: 15400 }]);
	assert.equal(messages['7'].text, 'Gửi mọi người file cấu hình mẫu');
});

test('poll and location are written into the text so they are not lost as "empty" messages', async () => {
	const messages = await load(provider());
	assert.equal(messages['8'].text, '[Poll] Chốt thời gian deploy bản chính thức? — 20:00 tối nay (2); 09:00 sáng mai (1)');
	assert.deepEqual(messages['8'].extra.poll, { question: 'Chốt thời gian deploy bản chính thức?', closed: false, totalVoters: 3 });
	assert.deepEqual(messages['8'].extra.renderedIntoText, ['poll']);
	assert.equal(messages['9'].text, '[Location] 10.776889, 106.700806');

	const off = await load(provider({ renderPolls: false, renderLocations: false }));
	assert.equal(off['8'].text, '');
	assert.equal(off['9'].text, '');
	const russian = await load(provider({ labels: { poll: 'Опрос' } }));
	assert.match(russian['8'].text, /^\[Опрос\] Chốt/);
});

test('service messages keep their details in extra.service and are marked as service', async () => {
	const messages = await load(provider());
	assert.equal(messages['1'].kind, 'service');
	assert.equal(messages['1'].text, '');
	assert.deepEqual(messages['1'].extra.service, { action: 'create_group', title: 'Dự Án Bot & AI 2026', members: ['Hoàng Nam', 'Thu Hà', 'Tuấn Anh'] });
	assert.deepEqual(messages['10'].extra.service, { action: 'pin_message', messageId: 8 });
	assert.equal(messages['10'].author.name, 'Hoàng Nam');
});

test('dates: date_unixtime is exact; a mismatching text date is reported, and can be trusted instead', async () => {
	const instance = provider();
	const messages = await load(instance);
	assert.equal(messages['2'].date, new Date(1766206930 * 1000).toISOString());
	// the sample's text dates say 2026-12-20 but its unix times are one year earlier: the module says so
	const diagnostics = instance.diagnostics();
	assert.equal(diagnostics.dateMismatch, 10);
	assert.match(diagnostics.warnings.join('\n'), /disagree by more than 15 hours/);

	const byText = await load(provider({ dateSource: 'date', utcOffsetMinutes: 180 }));
	assert.equal(byText['2'].date, '2026-12-20T05:02:10.000Z'); // 08:02:10 at UTC+3
});

test('messages without date_unixtime use the local text date and the configured UTC offset', () => {
	const raw = { id: 1, type: 'message', date: '2025-03-14T18:22:10', from: 'A', from_id: 'user1', text: 'x', edited: '2025-03-14T19:00:00' };
	const counts = [];
	const diag = { count: (key) => counts.push(key) };
	const utc = telegramMessageToNormalized(raw, { chatId: 'c', diag });
	assert.equal(utc.date, '2025-03-14T18:22:10.000Z');
	assert.equal(utc.editedAt, '2025-03-14T19:00:00.000Z');
	assert.ok(counts.includes('dateFromLocalText'));
	assert.equal(telegramMessageToNormalized(raw, { chatId: 'c', utcOffsetMinutes: 180 }).date, '2025-03-14T15:22:10.000Z');
	assert.equal(telegramMessageToNormalized(raw, { chatId: 'c', utcOffsetMinutes: -300 }).date, '2025-03-14T23:22:10.000Z');
});

test('real-world oddities: deleted account, old text format, media not exported, unknown media, cross-chat reply', () => {
	const base = { id: 5, type: 'message', date_unixtime: '1741976530', date: '2025-03-14T18:22:10' };
	const counts = [];
	const diag = { count: (key) => counts.push(key) };
	const convert = (extra) => telegramMessageToNormalized({ ...base, ...extra }, { chatId: 'c', diag });

	const deleted = convert({ from: null, from_id: 'user777', text: 'привет' });
	assert.equal(deleted.author.name, 'Deleted Account');
	assert.equal(deleted.author.id, 'user777');
	assert.equal(convert({ text: 'x' }).author.name, 'Unknown');

	// old exports have no text_entities: the text list is used
	assert.equal(convert({ from: 'A', from_id: 'u', text: ['Продам ', { type: 'bold', text: 'диван' }, ' ', { type: 'phone', text: '+7 900 000-00-00' }] }).text, 'Продам диван +7 900 000-00-00');

	const hidden = convert({ from: 'A', from_id: 'u', text: 'фото', photo: '(File not included. Change data exporting settings to download.)' });
	assert.equal(hidden.attachments[0].name, null);
	assert.ok(counts.includes('mediaNotExported'));

	const odd = convert({ from: 'A', from_id: 'u', text: '', file: 'x/y.bin', media_type: 'hologram' });
	assert.equal(odd.attachments[0].type, 'other');
	assert.ok(counts.includes('unknownMediaType:hologram'));

	assert.equal(convert({ from: 'A', from_id: 'u', text: 'a', reply_to_message_id: 3 }).replyToId, '3');
	const crossChat = convert({ from: 'A', from_id: 'u', text: 'a', reply_to_message_id: 3, reply_to_peer_id: 'channel99' });
	assert.equal(crossChat.replyToId, null); // a reply to a message of ANOTHER chat must not join a thread of this one
	assert.equal(crossChat.extra.replyToPeerId, 'channel99');

	const contact = convert({ from: 'A', from_id: 'u', text: '', contact_information: { first_name: 'Ivan', last_name: 'P', phone_number: '+7 900 111-22-33' } });
	assert.equal(contact.text, '[Contact] Ivan P, +7 900 111-22-33');

	assert.throws(() => telegramMessageToNormalized({ id: 9, type: 'message', from: 'A', from_id: 'u', text: 'no date' }, { chatId: 'c' }), /no usable date/);
	assert.throws(() => telegramMessageToNormalized({ type: 'message', date_unixtime: '1741976530', from: 'A', from_id: 'u', text: 'no id' }, { chatId: 'c' }), /id/);
});

test('large int64 ids stay exact (strings, never JSON numbers)', () => {
	const message = telegramMessageToNormalized({ id: '9007199254740993', type: 'message', date_unixtime: '1741976530', from: 'A', from_id: 'user9007199254740993', text: 'x', reply_to_message_id: '9007199254740992' }, { chatId: 'c' });
	assert.equal(message.id, '9007199254740993');
	assert.equal(message.replyToId, '9007199254740992');
});

// ------------------------------------------------------------------ streaming reader

test('the streaming reader gives the same messages as JSON.parse at EVERY chunk size', async () => {
	const expected = JSON.parse(await readFile(SAMPLE, 'utf8')).messages;
	const size = (await readFile(SAMPLE)).length;
	for (const highWaterMark of [1, 2, 3, 5, 7, 13, 64, 257, 1024, size, size + 1]) {
		const raws = [];
		let header;
		for await (const item of streamChatExport(SAMPLE, { highWaterMark })) {
			if (item.kind === 'header') header = item.header;
			else if (item.kind === 'message') raws.push(item.raw);
			else assert.fail(`unexpected ${item.kind}`);
		}
		assert.deepEqual(raws, expected, `chunk size ${highWaterMark}`);
		assert.deepEqual(header, { name: 'Dự Án Bot & AI 2026', type: 'private_supergroup', id: 2026888999 });
	}
});

test('the scanner is not fooled by braces, quotes, escapes, unicode and nested arrays inside strings', async () => {
	const tricky = [
		{ id: 1, type: 'message', text: 'a } b { c ] d [ "quoted" \\ backslash', text_entities: [{ type: 'plain', text: '{"json": "inside"}' }] },
		{ id: 2, type: 'message', text: 'emoji 😀 and "messages": [ fake ]', nested: { a: [1, [2, [3]]], b: '}' } },
		{ id: 3, type: 'message', text: 'Привет, мир — Dự Án Bot & AI' },
	];
	const path = join(dir, 'tricky.json');
	await writeFile(path, `\uFEFF${JSON.stringify({ about: 'x', name: 'messages', type: 'messages', id: 1, messages: tricky }, null, 1)}`);
	for (const highWaterMark of [1, 4, 9, 50, 100000]) {
		const raws = [];
		for await (const item of streamChatExport(path, { highWaterMark })) if (item.kind === 'message') raws.push(item.raw);
		assert.deepEqual(raws, tricky, `chunk size ${highWaterMark}`);
	}
});

test('a broken element is reported and the scan goes on; a truncated file is an error', async () => {
	const path = join(dir, 'broken.json');
	await writeFile(path, '{"name":"n","id":1,"messages":[{"id":1,"type":"message","date_unixtime":"1741976530","from":"A","from_id":"u","text":"ok"},{"id":2,"text":oops},{"id":3,"type":"message","date_unixtime":"1741976600","from":"A","from_id":"u","text":"still ok"}]}');
	const kinds = [];
	for await (const item of streamChatExport(path)) kinds.push(item.kind);
	assert.deepEqual(kinds, ['header', 'message', 'invalid', 'message']);

	const lenient = new TelegramExportProvider({ path, chatId: 'c', title: 't' });
	const info = await lenient.describe();
	assert.equal(info.messageCount, 2);
	assert.equal(lenient.diagnostics().skipped, 1);
	assert.match(lenient.diagnostics().skippedExamples[0].reason, /not valid JSON/);
	await assert.rejects(() => new TelegramExportProvider({ path, chatId: 'c', title: 't', strict: true }).describe(), /not valid JSON/);

	const truncated = join(dir, 'truncated.json');
	await writeFile(truncated, '{"name":"n","id":1,"messages":[{"id":1,"type":"message","date_unixtime":"1741976530","from":"A","from_id":"u","text":"ok"},{"id":2,"type":"mess');
	await assert.rejects(() => new TelegramExportProvider({ path: truncated, chatId: 'c', title: 't' }).describe(), /damaged.*truncated/s);
	await assert.rejects(() => collect(streamChatExport(truncated)), ExportShapeError);
});

test('a big export is streamed: 40 000 messages, parsed one at a time', async () => {
	const path = join(dir, 'big.json');
	const messages = Array.from({ length: 40_000 }, (_, i) => ({
		id: i + 1, type: 'message', date: '2025-03-14T18:22:10', date_unixtime: String(1741976530 + i * 60), from: `User ${i % 50}`, from_id: `user${i % 50}`,
		text: `Продам товар номер ${i}, цена ${i * 10} руб. {скобки} "кавычки"`, text_entities: [{ type: 'plain', text: `Продам товар номер ${i}, цена ${i * 10} руб. {скобки} "кавычки"` }],
		...(i % 3 === 0 ? { reply_to_message_id: Math.max(1, i) } : {}),
	}));
	await writeFile(path, JSON.stringify({ name: 'Big', type: 'public_supergroup', id: 7, messages }));
	const started = Date.now();
	const instance = new TelegramExportProvider({ path, chatId: 'big', title: 't' });
	const info = await instance.describe();
	assert.equal(info.messageCount, 40_000);
	assert.equal(instance.diagnostics().converted, 40_000);
	assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
	assert.equal((await instance.getMessage('39999')).text.startsWith('Продам товар номер 39998'), true);
});

// ------------------------------------------------------------------ other file shapes and plumbing

test('a whole-account export (chats.list) needs the chat to be named when it holds several', async () => {
	const chat = (name, id, text) => ({ name, type: 'private_group', id, messages: [{ id: 1, type: 'message', date_unixtime: '1741976530', from: 'A', from_id: 'u', text, text_entities: [{ type: 'plain', text }] }] });
	const path = join(dir, 'account.json');
	await writeFile(path, JSON.stringify({ about: 'Telegram export', personal_information: { first_name: 'X' }, chats: { about: 'chats', list: [chat('Alpha', 11, 'one'), chat('ВЯЗЬМА БАРАХОЛКА', 22, 'two')] } }));

	await assert.rejects(() => new TelegramExportProvider({ path, chatId: 'c', title: 't' }).describe(), /2 chats; set TELEGRAM_CHAT.*Alpha.*ВЯЗЬМА/s);
	const byName = new TelegramExportProvider({ path, chatId: 'c', title: 't', chat: 'ВЯЗЬМА БАРАХОЛКА' });
	assert.equal((await byName.describe()).title, 'ВЯЗЬМА БАРАХОЛКА');
	assert.equal((await byName.getMessage('1')).text, 'two');
	assert.equal((await new TelegramExportProvider({ path, chatId: 'c', title: 't', chat: '11' }).getMessage('1')).text, 'one');
	await assert.rejects(() => new TelegramExportProvider({ path, chatId: 'c', title: 't', chat: 'nope' }).describe(), /No chat "nope"/);

	const junk = join(dir, 'junk.json');
	await writeFile(junk, '{"hello": "world"}');
	await assert.rejects(() => new TelegramExportProvider({ path: junk, chatId: 'c', title: 't' }).describe(), /no "messages" array and no chats\.list/);
	await assert.rejects(() => new TelegramExportProvider({ path: join(dir, 'missing.json'), chatId: 'c', title: 't' }).describe(), /not found/);
});

test('a repeated message id is skipped (first wins) and replies to unknown messages are counted', async () => {
	const path = join(dir, 'dups.json');
	const msg = (id, text, extra = {}) => ({ id, type: 'message', date_unixtime: String(1741976530 + id), from: 'A', from_id: 'u', text, text_entities: [{ type: 'plain', text }], ...extra });
	await writeFile(path, JSON.stringify({ name: 'D', id: 1, messages: [msg(1, 'first'), msg(1, 'second'), msg(2, 'reply', { reply_to_message_id: 999 })] }));
	const instance = new TelegramExportProvider({ path, chatId: 'c', title: 't' });
	assert.equal((await instance.describe()).messageCount, 2);
	assert.equal((await instance.getMessage('1')).text, 'first');
	const diagnostics = instance.diagnostics();
	assert.equal(diagnostics.duplicateIds, 1);
	assert.equal(diagnostics.repliesToMessagesNotInExport, 1);
});

test('it is wired in as a provider: CHAT_DATA_PROVIDER=telegram-export and as CHAT_DATA_MODULE', async () => {
	const configured = await createChatDataProvider({ provider: 'telegram-export', path: SAMPLE, chatId: 'cfg', chatTitle: 't', telegramUtcOffsetMinutes: 0, telegramDateSource: 'unixtime', telegramStrict: false, telegramChat: '' });
	assert.equal(configured.id, 'telegram-export');
	assert.equal((await configured.describe()).messageCount, 10);

	const asModule = await createChatDataProvider({ provider: 'module', modulePath: join(dirname(SAMPLE), '..', '..', 'src', 'ai', 'data', 'telegram', 'index.js'), path: SAMPLE, chatId: 'mod', chatTitle: 't' });
	assert.equal((await asModule.describe()).chatId, 'mod');
});

// ------------------------------------------------------------------ through the whole pipeline

test('sample -> cleaning -> chunks: what is dropped, what is kept, how the reply thread is cut', async () => {
	const all = await collect(provider().messages());
	const { messages, report } = cleanMessages(all);
	assert.deepEqual(report.dropped, { service: 2, empty: 2, noise: 0, duplicate: 0, provider: 0 }); // 2 service; the voice and the sticker have no text
	assert.deepEqual(messages.map((message) => message.id), ['2', '3', '4', '7', '8', '9']);

	const { chunks } = chunkConversation(messages);
	const thread = chunks.find((chunk) => chunk.messageIds.includes('3'));
	assert.deepEqual(thread.messageIds, ['2', '3']); // the reply stays with the message it answers
	assert.match(thread.text, /Hoàng Nam: Mọi người kiểm tra lại schema/);
	assert.match(thread.text, /Thu Hà \(ответ\): Đã check xong/);
});

test('sample -> indexing -> a Vietnamese question finds the poll message with author, date and id', async () => {
	const instance = provider();
	const store = new LocalVectorStore({ dir: join(dir, 'vec') });
	const embedder = new HashingEmbedder();
	const result = await new IndexingPipeline({ provider: instance, embedder, store, chunking: {}, batchSize: 8 }).run({});
	assert.equal(result.messages.loaded, 10);
	assert.equal(result.messages.kept, 6);
	assert.equal(result.dataset.title, 'Dự Án Bot & AI 2026');

	const rag = new RagService({ provider: instance, embedder, store, llm: new MockProvider(), settings: { topK: 4, minScore: 0.1, relativeCutoff: 0.5, contextMaxChars: 4000 }, chatTitle: 't' });
	const answer = await rag.ask('Chốt thời gian deploy bản chính thức khi nào?');
	assert.equal(answer.status, 'full');
	const source = answer.sources[0];
	assert.equal(source.messageId, '8');
	assert.equal(source.author, 'Hoàng Nam');
	assert.equal(source.date, '2025-12-20T05:20:00.000Z');
	assert.match(source.quote, /deploy/);
	assert.equal((await rag.getOriginalMessage('8')).id, '8'); // and the original is restorable from the source data
});

test('reading the file with a plain stream still works for CRLF files and a missing trailing newline', async () => {
	const text = (await readFile(SAMPLE, 'utf8')).replace(/\n/g, '\r\n').trimEnd();
	const path = join(dir, 'crlf.json');
	await writeFile(path, text);
	const raws = [];
	for await (const item of streamChatExport(path, { highWaterMark: 11 })) if (item.kind === 'message') raws.push(item.raw.id);
	assert.deepEqual(raws, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	assert.ok(createReadStream); // keep the import used
});

test('the converter script writes the exchange format that the jsonl provider reads back unchanged', async () => {
	const out = join(dir, 'converted.jsonl');
	const script = join(dirname(SAMPLE), '..', '..', 'scripts', 'telegram-to-jsonl.js');
	const { stdout } = await promisify(execFile)('node', [script, SAMPLE, out, '--chat-id=proj'], { encoding: 'utf8' });
	assert.match(stdout, /10 messages written/);
	assert.match(stdout, /warning: 10 × date and date_unixtime disagree/);

	const direct = await collect(provider().messages());
	const reread = await collect(new JsonlChatDataProvider({ path: out, chatId: 'x', title: 'x' }).messages());
	assert.deepEqual(reread, direct);
	await assert.rejects(promisify(execFile)('node', [script], { encoding: 'utf8' }), (error) => error.code === 2 && /Usage/.test(error.stderr));
});

test('TELEGRAM_* settings are validated (the offset may be negative)', () => {
	const config = loadAiConfig({ TELEGRAM_UTC_OFFSET_MINUTES: '-300', TELEGRAM_DATE_SOURCE: 'date', TELEGRAM_STRICT: 'true', TELEGRAM_CHAT: 'ВЯЗЬМА БАРАХОЛКА' });
	assert.deepEqual(
		[config.chatData.telegramUtcOffsetMinutes, config.chatData.telegramDateSource, config.chatData.telegramStrict, config.chatData.telegramChat],
		[-300, 'date', true, 'ВЯЗЬМА БАРАХОЛКА'],
	);
	assert.equal(loadAiConfig({}).chatData.telegramUtcOffsetMinutes, 0);
	assert.throws(() => loadAiConfig({ TELEGRAM_UTC_OFFSET_MINUTES: '3h' }), /TELEGRAM_UTC_OFFSET_MINUTES/);
	assert.throws(() => loadAiConfig({ TELEGRAM_UTC_OFFSET_MINUTES: '900' }), /between -720 and 840/);
	assert.throws(() => loadAiConfig({ TELEGRAM_DATE_SOURCE: 'maybe' }), /TELEGRAM_DATE_SOURCE/);
});
