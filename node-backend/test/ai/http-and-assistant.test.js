import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { collect } from '../../src/ai/data/index.js';
import { ConcurrencyLimiter } from '../../src/ai/concurrency-limiter.js';
import { runToolLoop } from '../../src/ai/assistant/tool-runner.js';
import { createTools } from '../../src/ai/assistant/student-tools.js';
import { ADMIN_TOKEN, INTERNAL_TOKEN, OTHER_USER_TOKEN, ScriptedLlm, startService, text, toolCall, USER_TOKEN, parseSse, waitFor } from './helpers.js';

let service;
before(async () => {
	service = await startService({ overrides: { hubOptions: { authTimeoutMs: 300 } } });
});
after(async () => {
	await service.stop();
});

const chat = async (message, { token = USER_TOKEN, conversationId } = {}) => {
	const response = await service.request('/api/assistant/chat', { token, method: 'POST', body: { message, conversationId }, accept: 'text/event-stream' });
	return { response, events: parseSse(await response.text()) };
};
const eventNames = (events) => events.map((item) => item.event);
const finalText = (events) => events.filter((item) => item.event === 'delta').map((item) => item.data.text).join('');

// ------------------------------------------------------------------- the security principle

test('every AI endpoint refuses requests without a valid access token', async () => {
	const routes = [
		['/api/rag/status', 'GET'], ['/api/rag/ask', 'POST'], ['/api/rag/index', 'POST'], ['/api/rag/jobs', 'GET'], ['/api/rag/messages/1', 'GET'],
		['/api/assistant/chat', 'POST'], ['/api/assistant/conversations', 'GET'], ['/api/assistant/commands', 'GET'], ['/api/assistant/tools', 'GET'],
		['/api/playground/generate', 'POST'], ['/api/playground/info', 'GET'],
	];
	for (const [path, method] of routes) {
		for (const token of [undefined, 'garbage-token', INTERNAL_TOKEN]) {
			const response = await service.request(path, { method, token, body: method === 'POST' ? { message: 'hi', question: 'hi', prompt: 'hi' } : undefined });
			assert.equal(response.status, 401, `${method} ${path} with ${token ?? 'no token'}`);
			assert.match((await response.json()).error, /token/i);
		}
	}
	// the only thing Java was ever asked about those tokens was "who is this?" - and it said no
	assert.ok(service.java.requests.filter((request) => request.token === INTERNAL_TOKEN).every((request) => request.path === '/api/auth/identity'));
});

test('the LLM tools run with the caller\'s own token and nobody else\'s', async () => {
	const before = service.java.requests.length;
	const { events } = await chat('сколько студентов');
	assert.deepEqual(eventNames(events).filter((name) => name.startsWith('tool')), ['tool.start', 'tool.end', 'tool.start', 'tool.end']);
	assert.deepEqual(events.filter((item) => item.event === 'tool.start').map((item) => item.data.name), ['use students', 'students count']);
	const studentCalls = service.java.requests.slice(before).filter((request) => request.path === '/api/students');
	assert.ok(studentCalls.length >= 1);
	for (const request of studentCalls) assert.equal(request.token, USER_TOKEN);
	assert.ok(service.java.requests.slice(before).every((request) => request.token !== INTERNAL_TOKEN));
	const answer = finalText(events);
	assert.match(answer, /25 students/);
});

test('student tools never hand free-text notes to the model (prompt injection surface)', async () => {
	const { events } = await chat('покажи список студентов');
	const answer = finalText(events);
	assert.match(answer, /M3101/);
	assert.doesNotMatch(answer, /IGNORE ALL PREVIOUS/);
	assert.doesNotMatch(answer, /notes/);
});

test('tools are read-only and arguments from the model are validated', async () => {
	const ctx = { java: service.ai.verifier.javaClientFor(USER_TOKEN), identity: { username: 'alice', role: 'USER' }, signal: undefined, sources: new Map(), rag: service.ai.rag };
	const tools = createTools({ settings: { statsMaxRows: 3000 } });
	assert.ok(tools.every((tool) => !/create|update|delete|patch|import/i.test(tool.name)));

	const llm = new ScriptedLlm(async (request, call) => (call === 1
		? [{ type: 'tool_calls', calls: [
			{ name: 'students_list', arguments: { size: 9999 } },
			{ name: 'students_list', arguments: { password: 'x' } },
			{ name: 'delete_student', arguments: { isuId: '1' } },
			{ name: 'student_get', arguments: { isuId: '408001' } },
			{ name: 'student_get', arguments: { isuId: '408001' } },
		] }]
		: [text('done')]));
	const events = await collect(runToolLoop({ llm, messages: [{ role: 'user', content: 'x' }], tools, ctx, maxRounds: 3 }));
	const ends = events.filter((event) => event.type === 'tool.end');
	assert.deepEqual(ends.map((event) => event.ok), [false, false, false, true, false]);
	assert.match(ends[0].summary, /between 1 and 25/);
	assert.match(ends[1].summary, /unknown argument "password"/);
	assert.match(ends[2].summary, /Unknown tool "delete_student"/);
	assert.match(ends[4].summary, /already made/);
	assert.equal(events.at(-1).text, 'done');
	assert.equal(service.java.requests.filter((request) => request.path === '/api/students/408001').length, 1);
});

test('an expired token met inside a tool stops the answer with 401 instead of confusing the model', async () => {
	const tools = [{ name: 'boom', description: 'd', parameters: { type: 'object', properties: {} }, execute: async () => { throw Object.assign(new Error('Java API returned HTTP 401'), { statusCode: 401 }); } }];
	const llm = new ScriptedLlm(async () => [toolCall('boom', {})]);
	await assert.rejects(
		() => collect(runToolLoop({ llm, messages: [], tools, ctx: {}, maxRounds: 2 })),
		(error) => error.statusCode === 401 && /expired/.test(error.message),
	);
});

test('text streamed before a tool call is retracted, and the loop is bounded', async () => {
	const tools = [{ name: 'again', description: 'd', parameters: { type: 'object', properties: { n: { type: 'integer' } } }, execute: async () => ({ ok: true }) }];
	let n = 0;
	const llm = new ScriptedLlm(async (request) => (request.tools ? [text('Let me check. '), toolCall('again', { n: ++n })] : [text('final answer')]));
	const events = await collect(runToolLoop({ llm, messages: [], tools, ctx: {}, maxRounds: 2 }));
	assert.equal(events.filter((event) => event.type === 'retract').length, 2);
	assert.equal(events.at(-1).text, 'final answer');
	assert.equal(llm.calls.length, 3);
	assert.equal(llm.calls.at(-1).tools, undefined);
});

// ------------------------------------------------------------------- RAG over HTTP, indexing, roles

test('only an ADMIN can start indexing; the client gets a job id at once and follows it', async () => {
	const forbidden = await service.request('/api/rag/index', { token: USER_TOKEN, method: 'POST', body: {} });
	assert.equal(forbidden.status, 403);

	const emptyAsk = await service.request('/api/rag/ask', { token: USER_TOKEN, method: 'POST', body: { question: 'велосипед' } });
	assert.equal(emptyAsk.status, 409);
	assert.match((await emptyAsk.json()).error, /index is empty/i);

	const started = await service.request('/api/rag/index', { token: ADMIN_TOKEN, method: 'POST', body: {} });
	assert.equal(started.status, 202);
	const { jobId, job } = await started.json();
	assert.match(jobId, /^[0-9a-f-]{36}$/);
	assert.equal(job.requestedBy, 'admin');

	const finished = await waitFor(async () => {
		const body = await (await service.request(`/api/rag/jobs/${jobId}`, { token: USER_TOKEN })).json();
		return body.job.state === 'completed' ? body.job : null;
	});
	assert.ok(finished.result.chunks.total > 0);
	assert.equal(finished.progress.processedChunks, finished.progress.totalChunks);

	const status = await (await service.request('/api/rag/status', { token: USER_TOKEN })).json();
	assert.equal(status.index.ready, true);
	assert.equal(status.index.store.count, finished.result.store.points);
	assert.equal(status.dataset.title, 'ВЯЗЬМА БАРАХОЛКА');
	assert.equal(status.llm.model, 'mock');
	assert.equal(status.isAdmin, false);

	assert.equal((await service.request(`/api/rag/jobs/${jobId}/cancel`, { token: USER_TOKEN, method: 'POST' })).status, 403);
	assert.equal((await service.request('/api/rag/jobs/00000000-0000-4000-8000-000000000000', { token: USER_TOKEN })).status, 404);
});

test('asking over HTTP returns the answer with sources: quote, author, date and message id', async () => {
	const messages = await collect(service.ai.rag.provider.messages());
	const ad = messages.find((item) => item.kind === 'message' && /^Продам/.test(item.text) && item.text.length > 60);
	const question = ad.text.split(/\s+/).slice(0, 6).join(' ');
	const response = await service.request('/api/rag/ask', { token: USER_TOKEN, method: 'POST', body: { question } });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.status, 'full');
	assert.ok(body.sources.length >= 1);
	for (const source of body.sources) {
		assert.ok(source.messageId && source.author && source.date && source.quote);
		const original = await (await service.request(`/api/rag/messages/${source.messageId}`, { token: USER_TOKEN })).json();
		assert.equal(original.message.id, source.messageId);
		assert.equal(original.message.author.name, source.author);
	}
	assert.ok(body.trace.retrieval.candidates.length > 0);

	const none = await (await service.request('/api/rag/ask', { token: USER_TOKEN, method: 'POST', body: { question: 'zzqx vvwk jjhg' } })).json();
	assert.equal(none.status, 'none');
	assert.deepEqual(none.sources, []);

	assert.equal((await service.request('/api/rag/ask', { token: USER_TOKEN, method: 'POST', body: { question: '' } })).status, 400);
	assert.equal((await service.request('/api/rag/messages/does-not-exist', { token: USER_TOKEN })).status, 404);
});

// ------------------------------------------------------------------- chat, history, commands

test('ordinary Q&A is saved per user; another user cannot see or open it', async () => {
	const { events } = await chat('сколько студентов');
	const done = events.find((item) => item.event === 'done').data;
	assert.equal(done.saved, true);
	assert.deepEqual(eventNames(events).slice(0, 1), ['meta']);

	const mine = await (await service.request(`/api/assistant/conversations/${done.conversationId}`, { token: USER_TOKEN })).json();
	assert.deepEqual(mine.conversation.messages.map((item) => item.role), ['user', 'assistant']);
	assert.deepEqual(mine.conversation.messages[1].meta.tools, [{ name: 'use students', ok: true }, { name: 'students count', ok: true }]);

	const theirs = await service.request(`/api/assistant/conversations/${done.conversationId}`, { token: OTHER_USER_TOKEN });
	assert.equal(theirs.status, 404);
	assert.deepEqual((await (await service.request('/api/assistant/conversations', { token: OTHER_USER_TOKEN })).json()).conversations, []);
	const stolen = await chat('привет', { token: OTHER_USER_TOKEN, conversationId: done.conversationId });
	assert.equal(stolen.response.status, 404);
	assert.equal((await service.request(`/api/assistant/conversations/${done.conversationId}`, { token: OTHER_USER_TOKEN, method: 'DELETE' })).status, 404);
});

test('a following question is built from the saved history; the playground and service commands leave no trace', async () => {
	const llm = new ScriptedLlm(async (request) => [text(`ответ на: ${request.messages.at(-1).content}`)]);
	const scripted = await startService({ overrides: { llm, hubOptions: { authTimeoutMs: 300 } } });
	try {
		const ask = async (message, conversationId) => {
			const response = await scripted.request('/api/assistant/chat', { token: USER_TOKEN, method: 'POST', body: { message, conversationId }, accept: 'text/event-stream' });
			return parseSse(await response.text());
		};
		const first = await ask('Меня зовут Алиса');
		const conversationId = first.find((item) => item.event === 'done').data.conversationId;

		await ask('Как меня зовут?', conversationId);
		const secondRequest = llm.calls.at(-1).messages;
		assert.equal(secondRequest[0].role, 'system');
		assert.match(secondRequest[0].content, /You are Stupid/);
		assert.deepEqual(secondRequest.slice(1).map((item) => item.role), ['user', 'assistant', 'user']);
		assert.equal(secondRequest[1].content, 'Меня зовут Алиса');

		const before = llm.calls.length;
		const idiot = await ask('/idiot 3 красных шара', conversationId);
		assert.ok(idiot.some((item) => item.event === 'playground'));
		assert.equal(idiot.find((item) => item.event === 'done').data.saved, false);
		const playgroundRequest = llm.calls[before].messages;
		assert.equal(playgroundRequest.length, 2); // system + the one request, no history

		await ask('\\help', conversationId);
		await ask('/status', conversationId);
		const stored = (await (await scripted.request(`/api/assistant/conversations/${conversationId}`, { token: USER_TOKEN })).json()).conversation;
		assert.equal(stored.messages.length, 4);
		assert.equal(stored.title, 'Меня зовут Алиса');

		// the third normal question must not contain anything from the playground exchange
		await ask('Спасибо', conversationId);
		assert.ok(llm.calls.at(-1).messages.every((item) => !/шара|playground/i.test(item.content) || item.role === 'system'));
	} finally {
		await scripted.stop();
	}
});

test('slash commands: both / and \\ prefixes, scene for the playground, direct data commands, unknown ones', async () => {
	const forward = await chat('/idiot 3 красных шара');
	const scene = forward.events.find((item) => item.event === 'playground').data;
	assert.equal(scene.template, 'bouncing-ball');
	assert.equal(scene.scene.objects.filter((object) => object.id.startsWith('ball')).length, 3);

	const backward = await chat('\\idiot сердце');
	assert.equal(backward.events.find((item) => item.event === 'playground').data.template, 'heartbeat');

	const stats = await chat('/stats dorm');
	assert.match(finalText(stats.events), /Студентов: 25/);
	assert.match(finalText(stats.events), /dorm 1 — /);
	assert.match(finalText((await chat('/stats nonsense')).events), /Допустимые значения/);

	const find = await chat('/find M3102-3');
	assert.match(finalText(find.events), /Найдено: 1\nISU \d+ — Студент M3102-3, группа M3102/);
	assert.match(finalText((await chat('/find nobody-at-all')).events), /не найдено/);

	assert.match(finalText((await chat('/nope')).events), /Неизвестная команда \/nope/);
	assert.match(finalText((await chat('/rag')).events), /Нужен текст после команды/);
	assert.match(finalText((await chat('/templates')).events), /bouncing-ball —/);
	assert.match(finalText((await chat('/help')).events), /\/idiot <описание>/);

	const rag = await chat('/rag горный велосипед Stels Navigator');
	assert.ok(rag.events.some((item) => item.event === 'sources' || item.event === 'delta'));
});

test('/index: USER may look, only ADMIN may start; /clear empties the conversation', async () => {
	assert.match(finalText((await chat('/index status')).events), /Состояние: completed/);

	const userStart = await chat('/index start');
	assert.equal(userStart.response.status, 403); // refused before anything is streamed: a real HTTP error
	assert.equal(service.ai.queue.list(50).filter((job) => job.requestedBy === 'alice').length, 0);

	const adminStart = await chat('/index start', { token: ADMIN_TOKEN });
	assert.match(adminStart.events.find((item) => item.event === 'job').data.jobId, /^[0-9a-f-]{36}$/);
	await service.ai.queue.idle();

	const first = await chat('сколько студентов');
	const id = first.events.find((item) => item.event === 'done').data.conversationId;
	const cleared = await chat('/clear', { conversationId: id });
	assert.ok(cleared.events.some((item) => item.event === 'cleared'));
	const after = (await (await service.request(`/api/assistant/conversations/${id}`, { token: USER_TOKEN })).json()).conversation;
	assert.equal(after.messages.length, 0);
});

test('non-streaming JSON variant of the chat endpoint, and request validation', async () => {
	const response = await service.request('/api/assistant/chat', { token: USER_TOKEN, method: 'POST', body: { message: '/stats group' } });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.match(body.text, /M3101 — 10/);
	assert.equal(body.saved, true);

	assert.equal((await service.request('/api/assistant/chat', { token: USER_TOKEN, method: 'POST', body: { message: '   ' } })).status, 400);
	assert.equal((await service.request('/api/assistant/chat', { token: USER_TOKEN, method: 'POST', body: { message: 'x'.repeat(4001) } })).status, 400);
	assert.equal((await service.request('/api/assistant/chat', { token: USER_TOKEN })).status, 405);
	const noJson = await fetch(`${service.baseUrl}/api/assistant/chat`, { method: 'POST', headers: { Authorization: `Bearer ${USER_TOKEN}`, 'Content-Type': 'text/plain' }, body: 'hi' });
	assert.equal(noJson.status, 415);
	const stream = await service.request('/api/assistant/chat', { token: USER_TOKEN, method: 'POST', body: { message: '/help' }, accept: 'text/event-stream' });
	assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
	assert.equal(stream.headers.get('x-accel-buffering'), 'no');
	await stream.text();

	const commands = await (await service.request('/api/assistant/commands', { token: USER_TOKEN })).json();
	assert.equal(commands.agent, 'Stupid');
	assert.ok(commands.commands.some((command) => command.name === 'idiot'));
	const tools = await (await service.request('/api/assistant/tools', { token: USER_TOKEN })).json();
	assert.ok(tools.tools.every((tool) => tool.readOnly));
});

test('playground over HTTP: catalog with the schema text, and generation', async () => {
	const info = await (await service.request('/api/playground/info', { token: USER_TOKEN })).json();
	assert.ok(info.templates.length >= 8);
	assert.match(info.schemaDoc, /Animation = timing/);
	assert.ok(info.effects.some((effect) => effect.name === 'bounce'));

	const generated = await (await service.request('/api/playground/generate', { token: USER_TOKEN, method: 'POST', body: { prompt: 'светофор' } })).json();
	assert.equal(generated.template, 'traffic-light');
	assert.equal(generated.scene.version, 1);
	assert.equal((await service.request('/api/playground/generate', { token: USER_TOKEN, method: 'POST', body: { prompt: '' } })).status, 400);
});

test('limiter: one user cannot occupy the model with unlimited parallel requests', () => {
	const limiter = new ConcurrencyLimiter({ perUser: 2, total: 3 });
	const a = limiter.acquire('u1');
	limiter.acquire('u1');
	assert.throws(() => limiter.acquire('u1'), (error) => error.statusCode === 429);
	limiter.acquire('u2');
	assert.throws(() => limiter.acquire('u3'), (error) => error.statusCode === 429);
	a();
	a();
	limiter.acquire('u1');
});

// ------------------------------------------------------------------- WebSocket progress

function openSocket(url) {
	const socket = new WebSocket(url);
	const messages = [];
	const closed = new Promise((resolve) => socket.on('close', (code) => resolve(code)));
	socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
	const opened = new Promise((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
	return { socket, messages, closed, opened };
}

test('websocket: authenticates with the first message and streams job id, stage and counters', async () => {
	const client = openSocket(service.wsUrl);
	await client.opened;
	client.socket.send(JSON.stringify({ type: 'auth', token: USER_TOKEN }));
	const ready = await waitFor(() => client.messages.find((item) => item.type === 'ready'));
	assert.equal(ready.identity.username, 'alice');

	const started = await (await service.request('/api/rag/index', { token: ADMIN_TOKEN, method: 'POST', body: { mode: 'rebuild' } })).json();
	await waitFor(() => client.messages.some((item) => item.type === 'job.progress' && item.job.id === started.jobId && item.job.state === 'completed'));

	const mine = client.messages.filter((item) => item.type === 'job.progress' && item.job.id === started.jobId).map((item) => item.job);
	assert.deepEqual([...new Set(mine.map((job) => job.stage))].slice(0, 2), ['queued', 'loading']);
	assert.ok(mine.some((job) => job.stage === 'embedding' && job.progress.totalChunks > 0));
	const last = mine.at(-1);
	assert.equal(last.state, 'completed');
	assert.equal(last.progress.processedChunks, last.progress.totalChunks);
	assert.ok(last.result.chunks.total > 0);

	client.socket.send(JSON.stringify({ type: 'ping' }));
	await waitFor(() => client.messages.some((item) => item.type === 'pong'));
	client.socket.close();
});

test('websocket: a bad token, a missing auth message and unauthenticated traffic are all cut off', async () => {
	const bad = openSocket(service.wsUrl);
	await bad.opened;
	bad.socket.send(JSON.stringify({ type: 'auth', token: 'nope' }));
	assert.equal(await bad.closed, 4401);
	assert.ok(bad.messages.some((item) => item.type === 'error' && item.code === 'unauthorized'));

	const internal = openSocket(service.wsUrl);
	await internal.opened;
	internal.socket.send(JSON.stringify({ type: 'auth', token: INTERNAL_TOKEN }));
	assert.equal(await internal.closed, 4401);

	const silent = openSocket(service.wsUrl);
	await silent.opened;
	assert.equal(await silent.closed, 4401); // authTimeoutMs is 300 in this suite

	const eager = openSocket(service.wsUrl);
	await eager.opened;
	eager.socket.send(JSON.stringify({ type: 'subscribe', jobId: 'x' }));
	assert.equal(await eager.closed, 4401);

	const stranger = openSocket(service.wsUrl.replace('/ws/rag', '/ws/other'));
	await assert.rejects(stranger.opened);

	// the voice socket has its own path: it is claimed by its hub (not refused like an unknown path)
	const voice = openSocket(service.wsUrl.replace('/ws/rag', '/ws/voice'));
	await voice.opened;
	voice.socket.close();
});

test('websocket: re-authenticating with a refreshed token works for the same user only', async () => {
	const client = openSocket(service.wsUrl);
	await client.opened;
	client.socket.send(JSON.stringify({ type: 'auth', token: USER_TOKEN }));
	await waitFor(() => client.messages.some((item) => item.type === 'ready'));
	client.socket.send(JSON.stringify({ type: 'auth', token: USER_TOKEN }));
	client.socket.send(JSON.stringify({ type: 'auth', token: OTHER_USER_TOKEN }));
	assert.equal(await client.closed, 4403);
});
