import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { MockChatDataProvider } from '../../src/ai/data/index.js';
import { HashingEmbedder, OllamaEmbedder } from '../../src/ai/rag/embeddings/index.js';
import { IndexingPipeline } from '../../src/ai/rag/indexer.js';
import { JobQueue } from '../../src/ai/rag/job-queue.js';
import { LocalVectorStore, QdrantVectorStore, VectorStoreError } from '../../src/ai/rag/vector-store/index.js';
import { uuidFromString } from '../../src/ai/rag/text-utils.js';
import { waitFor } from './helpers.js';

let dir;
before(async () => {
	dir = await mkdtemp(join(tmpdir(), 'vec-'));
});
after(async () => {
	await rm(dir, { recursive: true, force: true });
});

const point = (id, vector, runId = 'r1') => ({ id, vector, payload: { chunkId: id, contentHash: `h-${id}`, runId } });

test('local store: cosine search, persistence across restart, stale removal, dimension guard', async () => {
	const path = join(dir, 'local');
	const store = new LocalVectorStore({ dir: path });
	await store.init({ dimensions: 3 });
	await store.upsert([point('a', [1, 0, 0]), point('b', [0, 1, 0]), point('c', [1, 1, 0])]);

	const hits = await store.search([2, 0.1, 0], { limit: 2 });
	assert.deepEqual(hits.map((hit) => hit.id), ['a', 'c']);
	assert.ok(hits[0].score > 0.99);
	assert.deepEqual([...(await store.existing(['a', 'zzz']))], [['a', 'h-a']]);

	// re-upsert replaces, deleteStale keeps only the current run and compacts the files
	await store.upsert([point('a', [0, 0, 1], 'r2')]);
	await store.touch(['b'], 'r2');
	assert.equal(await store.deleteStale('r2'), 1);
	assert.equal(await store.count(), 2);

	const reopened = new LocalVectorStore({ dir: path });
	await reopened.tryOpen();
	assert.equal(await reopened.count(), 2);
	assert.equal((await reopened.search([0, 0, 1], { limit: 1 }))[0].id, 'a');

	await assert.rejects(() => new LocalVectorStore({ dir: path }).init({ dimensions: 5 }), (error) => error instanceof VectorStoreError && error.code === 'dimension_mismatch');
	await assert.rejects(() => reopened.upsert([point('x', [1, 2])]), /expected 3/);
});

test('local store survives a torn last line and a half-written vector row', async () => {
	const path = join(dir, 'torn');
	const store = new LocalVectorStore({ dir: path });
	await store.init({ dimensions: 2 });
	await store.upsert([point('a', [1, 0]), point('b', [0, 1])]);
	const lines = await readFile(join(path, 'points.ndjson'), 'utf8');
	await writeFile(join(path, 'points.ndjson'), `${lines}{"id":"c","payl`);
	const reopened = new LocalVectorStore({ dir: path });
	await reopened.tryOpen();
	assert.equal(await reopened.count(), 2);
});

test('qdrant store speaks the REST API: uuid ids, cosine collection, payload filter delete', async () => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		const { pathname } = new URL(url);
		const body = init.body ? JSON.parse(init.body) : undefined;
		calls.push({ method: init.method, pathname, body, headers: init.headers });
		const ok = (result) => new Response(JSON.stringify({ result, status: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
		if (init.method === 'GET') return new Response('{}', { status: 404 });
		if (pathname.endsWith('/points/search')) return ok([{ id: uuidFromString('c1'), score: 0.8, payload: { chunkId: 'c1', text: 't' } }]);
		if (pathname.endsWith('/points/count')) return ok({ count: 7 });
		if (pathname.endsWith('/points') && init.method === 'POST') return ok([{ id: uuidFromString('c1'), payload: { chunkId: 'c1', contentHash: 'h1' } }]);
		return ok({ status: 'acknowledged' });
	};
	const store = new QdrantVectorStore({ url: 'http://q:6333/', collection: 'chat', apiKey: 'secret', fetchImpl });
	await store.init({ dimensions: 4 });
	assert.equal(calls[1].method, 'PUT');
	assert.deepEqual(calls[1].body, { vectors: { size: 4, distance: 'Cosine' } });
	assert.equal(calls[1].headers['api-key'], 'secret');

	await store.upsert([{ id: 'c1', vector: new Float32Array([1, 0, 0, 0]), payload: { runId: 'r' } }]);
	const upsert = calls.at(-1);
	assert.equal(upsert.pathname, '/collections/chat/points');
	assert.equal(upsert.body.points[0].id, uuidFromString('c1'));
	assert.equal(upsert.body.points[0].payload.chunkId, 'c1');

	const hits = await store.search([1, 0, 0, 0], { limit: 3, minScore: 0.3 });
	assert.deepEqual(hits, [{ id: 'c1', score: 0.8, payload: { chunkId: 'c1', text: 't' } }]);
	assert.equal(calls.at(-1).body.score_threshold, 0.3);
	assert.deepEqual([...(await store.existing(['c1']))], [['c1', 'h1']]);

	await store.deleteStale('run-9');
	const deletion = calls.find((call) => call.pathname.endsWith('/points/delete'));
	assert.deepEqual(deletion.body.filter, { must_not: [{ key: 'runId', match: { value: 'run-9' } }] });

	const unreachable = new QdrantVectorStore({ url: 'http://q:6333', collection: 'c', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
	await assert.rejects(() => unreachable.count(), (error) => error.code === 'unreachable' && error.statusCode === 503);
});

test('ollama embedder calls /api/embed, learns the dimension and explains a missing model', async () => {
	const seen = [];
	const embedder = new OllamaEmbedder({
		baseUrl: 'http://ollama:11434', model: 'bge-m3',
		fetchImpl: async (url, init) => {
			seen.push({ url, body: JSON.parse(init.body) });
			return new Response(JSON.stringify({ embeddings: JSON.parse(init.body).input.map(() => [0.1, 0.2, 0.3]) }), { status: 200 });
		},
	});
	assert.equal(await embedder.probe(), 3);
	assert.equal(seen[0].url, 'http://ollama:11434/api/embed');
	assert.equal(seen[0].body.model, 'bge-m3');
	assert.equal((await embedder.embed(['a', 'b'])).length, 2);

	const missing = new OllamaEmbedder({ baseUrl: 'http://o', model: 'nope', fetchImpl: async () => new Response('model not found', { status: 404 }) });
	await assert.rejects(() => missing.embed(['x']), /ollama pull nope/);
});

function pipelineFor(name, { embedder = new HashingEmbedder(), count = 250 } = {}) {
	const store = new LocalVectorStore({ dir: join(dir, name) });
	const provider = new MockChatDataProvider({ count });
	return { store, provider, embedder, pipeline: new IndexingPipeline({ provider, embedder, store, chunking: {}, batchSize: 20 }) };
}

test('pipeline reports every stage, stores messageIds with each chunk and resumes without re-embedding', async () => {
	const { pipeline, store, provider } = pipelineFor('pipe1');
	const stages = [];
	const first = await pipeline.run({}, { onProgress: (progress) => stages.push(progress) });

	assert.deepEqual([...new Set(stages.map((item) => item.stage))], ['loading', 'cleaning', 'chunking', 'embedding', 'finalizing']);
	const embedding = stages.filter((item) => item.stage === 'embedding');
	assert.equal(embedding.at(-1).processedChunks, embedding.at(-1).totalChunks);
	assert.equal(first.chunks.embedded, first.chunks.total);
	assert.equal(first.store.points, first.chunks.total);
	assert.equal(first.messages.loaded, 250);
	assert.ok(first.messages.droppedTotal > 0);
	assert.equal(first.dataset.title, 'ВЯЗЬМА БАРАХОЛКА');

	// every chunk is linked back to source messages that exist in the provider
	const [vector] = await new HashingEmbedder().embed(['продам велосипед']);
	const [hit] = await store.search(vector, { limit: 1 });
	assert.ok(hit.payload.messageIds.length > 0);
	const original = await provider.getMessage(hit.payload.messageIds[0]);
	assert.equal(original.id, hit.payload.messageIds[0]);
	assert.equal(hit.payload.messages[0].text.replace(/\s+/g, ' ').length > 0, true);

	const second = await pipeline.run({});
	assert.equal(second.chunks.embedded, 0);
	assert.equal(second.chunks.skippedUnchanged, first.chunks.total);
	assert.equal(second.store.points, first.chunks.total);

	const third = await pipeline.run({ mode: 'rebuild' });
	assert.equal(third.chunks.embedded, first.chunks.total);
	assert.equal(third.recreated, 'rebuild');
});

test('a changed embedding model recreates the index instead of mixing dimensions', async () => {
	const { store, provider } = pipelineFor('pipe2');
	const small = new IndexingPipeline({ provider, embedder: new HashingEmbedder({ dimensions: 64 }), store, chunking: {}, batchSize: 50 });
	await small.run({});
	const large = new IndexingPipeline({ provider, embedder: new HashingEmbedder({ dimensions: 128 }), store, chunking: {}, batchSize: 50 });
	const result = await large.run({});
	assert.equal(result.recreated, 'dimension_mismatch');
	assert.equal((await store.info()).dimensions, 128);
});

test('queue: returns the id at once, runs jobs one by one, emits progress, keeps the result', async () => {
	const { pipeline } = pipelineFor('queue1');
	const queue = new JobQueue({ runner: (job, context) => pipeline.run(job.params, context), storePath: join(dir, 'q1', 'jobs.json'), maxQueued: 2 });
	await queue.init();
	const updates = [];
	queue.on('update', (job) => updates.push(`${job.state}/${job.stage}`));

	const first = queue.enqueue({}, { requestedBy: 'admin' });
	const second = queue.enqueue({}, { requestedBy: 'admin' });
	assert.equal(first.state, 'queued');
	assert.match(first.id, /^[0-9a-f-]{36}$/);
	assert.equal(queue.get(second.id).state, 'queued');
	await queue.idle();

	assert.equal(queue.get(first.id).state, 'completed');
	assert.equal(queue.get(second.id).state, 'completed');
	assert.ok(queue.get(first.id).result.chunks.total > 0);
	assert.ok(updates.indexOf('running/embedding') > updates.indexOf('running/chunking'));
	assert.equal(queue.get(first.id).finishedAt <= queue.get(second.id).startedAt, true);
});

test('queue: a failing job is marked failed with the stage and message; a full queue says 429', async () => {
	const broken = { kind: 'broken', dimensions: 4, name: 'broken', probe: async () => 4, embed: async () => { throw new Error('embedding service exploded'); } };
	const { pipeline } = pipelineFor('queue2', { embedder: broken });
	const queue = new JobQueue({ runner: (job, context) => pipeline.run(job.params, context), storePath: join(dir, 'q2', 'jobs.json'), maxQueued: 1 });
	await queue.init();
	const job = queue.enqueue({});
	queue.enqueue({});
	assert.throws(() => queue.enqueue({}), (error) => error.statusCode === 429);
	await queue.idle();
	const failed = queue.get(job.id);
	assert.equal(failed.state, 'failed');
	assert.equal(failed.error.stage, 'embedding');
	assert.match(failed.error.message, /embedding service exploded/);
});

test('queue: cancelling a running job aborts it; a restart marks interrupted jobs failed', async () => {
	const runner = (job, { signal }) => new Promise((resolve, reject) => {
		signal.addEventListener('abort', () => reject(signal.reason));
	});
	const storePath = join(dir, 'q3', 'jobs.json');
	const queue = new JobQueue({ runner, storePath });
	await queue.init();
	const job = queue.enqueue({});
	await waitFor(() => queue.get(job.id).state === 'running');
	queue.cancel(job.id);
	await queue.idle();
	assert.equal(queue.get(job.id).state, 'cancelled');

	const stuck = queue.enqueue({});
	await waitFor(() => queue.get(stuck.id).state === 'running');
	await queue.persisting;
	// "crash": a new process reads the file while the job was still running
	const afterRestart = new JobQueue({ runner, storePath });
	await afterRestart.init();
	assert.equal(afterRestart.get(stuck.id).state, 'failed');
	assert.match(afterRestart.get(stuck.id).error.message, /Interrupted/);
	await queue.shutdown();
});
