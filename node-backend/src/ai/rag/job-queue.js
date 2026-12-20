import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class QueueFullError extends Error {
	constructor(limit) {
		super(`The indexing queue is full (${limit} waiting jobs). Try again when one has finished.`);
		this.name = 'QueueFullError';
		this.statusCode = 429;
	}
}

const ACTIVE = new Set(['queued', 'running']);
const PROGRESS_EMIT_INTERVAL_MS = 120;
const KEEP_JOBS = 50;

/**
 * Background job queue for indexing. A client starting indexing gets the job id immediately (202);
 * a single worker loop runs the jobs one after another so two runs never write the same index.
 *
 *   queued -> running -> completed | failed | cancelled
 *
 * Job records are persisted (jobs.json) on every state change, so status survives a restart. A job that
 * was queued or running when the process died is marked `failed` ("interrupted"): re-running it resumes
 * cheaply because unchanged chunks are skipped.
 * Every change is emitted as 'update' (progress updates are rate-limited) - the WebSocket hub listens.
 */
export class JobQueue extends EventEmitter {
	constructor({ runner, storePath, maxQueued = 5, now = () => new Date() }) {
		super();
		this.runner = runner;
		this.storePath = storePath;
		this.maxQueued = maxQueued;
		this.now = now;
		this.jobs = new Map();
		this.order = [];
		this.running = null;
		this.controllers = new Map();
		this.lastProgressEmit = 0;
		this.persisting = Promise.resolve();
		this.draining = null;
	}

	async init() {
		try {
			const data = JSON.parse(await readFile(this.storePath, 'utf8'));
			for (const job of data.jobs ?? []) {
				if (ACTIVE.has(job.state)) {
					job.state = 'failed';
					job.finishedAt = this.now().toISOString();
					job.error = { message: 'Interrupted by a service restart. Start indexing again: finished work is reused.', stage: job.stage };
				}
				this.jobs.set(job.id, job);
				this.order.push(job.id);
			}
		} catch {
			// first start or unreadable file: begin empty
		}
	}

	#snapshot(job) {
		return structuredClone(job);
	}

	#persist() {
		const jobs = this.order.map((id) => this.jobs.get(id));
		this.persisting = this.persisting.then(async () => {
			try {
				await mkdir(dirname(this.storePath), { recursive: true });
				const temporary = `${this.storePath}.tmp`;
				await writeFile(temporary, JSON.stringify({ version: 1, jobs }));
				await rename(temporary, this.storePath);
			} catch (error) {
				console.error(`Job store write failed: ${error.message}`);
			}
		});
		return this.persisting;
	}

	#emit(job, { force = true } = {}) {
		const time = Date.now();
		if (!force && time - this.lastProgressEmit < PROGRESS_EMIT_INTERVAL_MS) return;
		this.lastProgressEmit = time;
		this.emit('update', this.#snapshot(job));
	}

	/** Queues a job and returns it (state 'queued') without waiting for it. */
	enqueue(params = {}, { requestedBy = 'unknown' } = {}) {
		const waiting = this.order.filter((id) => this.jobs.get(id).state === 'queued').length;
		if (waiting >= this.maxQueued) throw new QueueFullError(this.maxQueued);

		const job = {
			id: randomUUID(),
			kind: 'index',
			state: 'queued',
			stage: 'queued',
			params,
			requestedBy,
			createdAt: this.now().toISOString(),
			startedAt: null,
			finishedAt: null,
			progress: { processedMessages: 0, totalMessages: null, processedChunks: 0, totalChunks: null },
			error: null,
			result: null,
		};
		this.jobs.set(job.id, job);
		this.order.push(job.id);
		while (this.order.length > KEEP_JOBS) {
			const dropId = this.order.find((id) => !ACTIVE.has(this.jobs.get(id).state));
			if (!dropId) break;
			this.order.splice(this.order.indexOf(dropId), 1);
			this.jobs.delete(dropId);
		}
		void this.#persist();
		this.#emit(job);
		const queuedSnapshot = this.#snapshot(job);
		this.draining ??= this.#drain().finally(() => {
			this.draining = null;
		});
		return queuedSnapshot;
	}

	get(id) {
		const job = this.jobs.get(id);
		return job ? this.#snapshot(job) : null;
	}

	/** Newest first. */
	list(limit = 20) {
		return this.order.slice(-limit).reverse().map((id) => this.#snapshot(this.jobs.get(id)));
	}

	latest() {
		return this.order.length > 0 ? this.#snapshot(this.jobs.get(this.order[this.order.length - 1])) : null;
	}

	cancel(id) {
		const job = this.jobs.get(id);
		if (!job || !ACTIVE.has(job.state)) return null;
		if (job.state === 'queued') {
			job.state = 'cancelled';
			job.stage = 'cancelled';
			job.finishedAt = this.now().toISOString();
			void this.#persist();
			this.#emit(job);
		} else {
			this.controllers.get(id)?.abort(new DOMException('Indexing was cancelled', 'AbortError'));
		}
		return this.#snapshot(job);
	}

	/** Resolves when the queue is idle (used by tests and graceful shutdown). */
	async idle() {
		while (this.draining) await this.draining;
	}

	async shutdown() {
		for (const controller of this.controllers.values()) controller.abort(new DOMException('Shutting down', 'AbortError'));
		await this.idle();
		await this.persisting;
	}

	async #drain() {
		for (;;) {
			const nextId = this.order.find((id) => this.jobs.get(id).state === 'queued');
			if (!nextId) return;
			await this.#execute(this.jobs.get(nextId));
		}
	}

	async #execute(job) {
		const controller = new AbortController();
		this.controllers.set(job.id, controller);
		this.running = job.id;
		job.state = 'running';
		job.stage = 'loading';
		job.startedAt = this.now().toISOString();
		void this.#persist();
		this.#emit(job);
		try {
			const result = await this.runner(this.#snapshot(job), {
				signal: controller.signal,
				onProgress: ({ stage, ...progress }) => {
					const stageChanged = stage !== job.stage;
					job.stage = stage;
					job.progress = { ...job.progress, ...progress };
					this.#emit(job, { force: stageChanged });
				},
			});
			job.state = 'completed';
			job.stage = 'completed';
			job.result = result;
			job.error = null;
		} catch (error) {
			if (controller.signal.aborted) {
				job.state = 'cancelled';
				job.stage = 'cancelled';
				job.error = null;
			} else {
				job.state = 'failed';
				job.error = { message: error.message || 'Indexing failed', stage: error.stage ?? job.stage };
				job.stage = 'failed';
			}
		} finally {
			job.finishedAt = this.now().toISOString();
			this.controllers.delete(job.id);
			this.running = null;
			await this.#persist();
			this.#emit(job);
		}
	}
}
