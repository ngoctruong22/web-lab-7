import { randomUUID } from 'node:crypto';
import { collect } from '../data/contracts.js';
import { chunkConversation } from './chunking.js';
import { cleanMessages } from './cleaning.js';
import { sha1 } from './text-utils.js';

export class IndexingError extends Error {
	constructor(message, { stage, cause } = {}) {
		super(message, { cause });
		this.name = 'IndexingError';
		this.stage = stage;
	}
}

/**
 * The indexing pipeline, one run per queued job:
 *
 *   loading -> cleaning -> chunking -> embedding (batches, upsert) -> finalizing
 *
 * It is idempotent: a chunk id is derived from its messages, a content hash from its text and the
 * embedding model. Unchanged chunks are not embedded again, so an interrupted run resumes cheaply and
 * a re-run after new messages only pays for the new ones. Chunks that no longer exist are removed at
 * the very end, never earlier, so a failed run cannot damage a working index.
 */
export class IndexingPipeline {
	constructor({ provider, embedder, store, chunking, batchSize = 16 }) {
		this.provider = provider;
		this.embedder = embedder;
		this.store = store;
		this.chunking = chunking;
		this.batchSize = batchSize;
	}

	/**
	 * @param {{mode?: 'incremental'|'rebuild', limit?: number}} params
	 * @param {{onProgress?: (p: object) => void, signal?: AbortSignal}} context
	 */
	async run(params = {}, { onProgress = () => {}, signal } = {}) {
		const startedAt = Date.now();
		const runId = randomUUID();
		const mode = params.mode === 'rebuild' ? 'rebuild' : 'incremental';
		let stage = 'loading';
		const progress = { processedMessages: 0, totalMessages: null, processedChunks: 0, totalChunks: null };
		const report = (patch = {}) => {
			Object.assign(progress, patch);
			onProgress({ stage, ...progress });
		};

		try {
			// ---- loading
			report();
			const info = await this.provider.describe();
			const limit = params.limit ?? Number.POSITIVE_INFINITY;
			progress.totalMessages = Math.min(info.messageCount ?? limit, limit);
			report();
			const raw = [];
			for await (const message of this.provider.messages({ limit: Number.isFinite(limit) ? limit : undefined })) {
				signal?.throwIfAborted();
				raw.push(message);
				if (raw.length % 500 === 0) report({ processedMessages: raw.length });
			}
			report({ processedMessages: raw.length, totalMessages: raw.length });
			if (raw.length === 0) throw new IndexingError('The chat data provider returned no messages', { stage });

			// ---- cleaning
			stage = 'cleaning';
			report();
			const cleaned = cleanMessages(raw);
			if (cleaned.messages.length === 0) throw new IndexingError('Nothing is left after cleaning', { stage });

			// ---- chunking
			stage = 'chunking';
			report();
			let chunks;
			let chunkStats;
			if (info.capabilities?.providesChunks && typeof this.provider.chunks === 'function') {
				chunks = await collect(this.provider.chunks());
				chunkStats = { chunker: 'provider', chunks: chunks.length };
			} else {
				const chunked = chunkConversation(cleaned.messages, this.chunking);
				chunks = chunked.chunks;
				chunkStats = chunked.stats;
			}
			report({ totalChunks: chunks.length, processedChunks: 0 });

			// ---- embedding
			stage = 'embedding';
			report();
			const dimensions = await this.embedder.probe({ signal });
			let recreated = null;
			if (mode === 'rebuild') {
				await this.store.recreate({ dimensions });
				recreated = 'rebuild';
			} else {
				try {
					await this.store.init({ dimensions });
				} catch (error) {
					if (error.code !== 'dimension_mismatch') throw error;
					await this.store.recreate({ dimensions });
					recreated = 'dimension_mismatch';
				}
			}

			const hashOf = (chunk) => sha1(`${this.embedder.name}\n${chunk.text}`);
			const existing = mode === 'rebuild' ? new Map() : await this.store.existing(chunks.map((chunk) => chunk.id));
			const unchanged = chunks.filter((chunk) => existing.get(chunk.id) === hashOf(chunk));
			const pending = chunks.filter((chunk) => existing.get(chunk.id) !== hashOf(chunk));
			if (unchanged.length > 0) await this.store.touch(unchanged.map((chunk) => chunk.id), runId);
			report({ processedChunks: unchanged.length });

			let embedded = 0;
			for (let offset = 0; offset < pending.length; offset += this.batchSize) {
				signal?.throwIfAborted();
				const batch = pending.slice(offset, offset + this.batchSize);
				const vectors = await this.embedder.embed(batch.map((chunk) => chunk.text), { signal });
				await this.store.upsert(batch.map((chunk, index) => ({
					id: chunk.id,
					vector: vectors[index],
					payload: {
						chunkId: chunk.id,
						chatId: chunk.chatId,
						text: chunk.text,
						messageIds: chunk.messageIds,
						messages: chunk.messages,
						startDate: chunk.startDate,
						endDate: chunk.endDate,
						authors: chunk.authors,
						rootMessageId: chunk.rootMessageId,
						meta: chunk.meta,
						contentHash: hashOf(chunk),
						embeddingModel: this.embedder.name,
						runId,
					},
				})));
				embedded += batch.length;
				report({ processedChunks: unchanged.length + embedded });
			}

			// ---- finalizing
			stage = 'finalizing';
			report();
			signal?.throwIfAborted();
			const removedStale = await this.store.deleteStale(runId);
			const total = await this.store.count();

			return {
				runId,
				mode,
				durationMs: Date.now() - startedAt,
				dataset: { chatId: info.chatId, title: info.title, source: info.source, period: info.period },
				messages: { loaded: raw.length, kept: cleaned.messages.length, dropped: cleaned.report.dropped, droppedTotal: cleaned.report.droppedTotal },
				chunks: { total: chunks.length, embedded, skippedUnchanged: unchanged.length, removedStale, stats: chunkStats },
				embedding: { model: this.embedder.name, dimensions, semantic: this.embedder.semantic !== false },
				store: { kind: this.store.kind, collection: this.store.collection, points: total },
				recreated,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			if (error instanceof IndexingError) throw error;
			throw new IndexingError(error.message, { stage, cause: error });
		}
	}
}
