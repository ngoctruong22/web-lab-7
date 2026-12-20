import { uuidFromString } from '../text-utils.js';
import { VectorStoreError } from './errors.js';

/**
 * Qdrant over its REST API (no client library). Point ids must be uint/UUID, so the deterministic
 * chunk id is mapped to a UUID and kept in the payload as `chunkId`. Distance: cosine.
 * Same contract as LocalVectorStore.
 */
export class QdrantVectorStore {
	constructor({ url, collection, apiKey = '', timeoutMs = 30_000, fetchImpl = fetch }) {
		this.kind = 'qdrant';
		this.url = url.replace(/\/+$/, '');
		this.collection = collection;
		this.apiKey = apiKey;
		this.timeoutMs = timeoutMs;
		this.fetchImpl = fetchImpl;
		this.dimensions = null;
		this.ready = false;
	}

	async #call(method, path, body, { allow404 = false } = {}) {
		const headers = { 'Content-Type': 'application/json' };
		if (this.apiKey) headers['api-key'] = this.apiKey;
		let response;
		try {
			response = await this.fetchImpl(`${this.url}${path}`, {
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(this.timeoutMs),
			});
		} catch (error) {
			throw new VectorStoreError(`Qdrant is unreachable (${this.url})`, { code: 'unreachable', statusCode: 503, cause: error });
		}
		if (response.status === 404 && allow404) return null;
		const payload = await response.json().catch(() => null);
		if (!response.ok) {
			const detail = payload?.status?.error ?? payload?.message ?? `HTTP ${response.status}`;
			throw new VectorStoreError(`Qdrant error: ${detail}`, { code: 'qdrant_error', statusCode: 502 });
		}
		return payload;
	}

	#path(suffix = '') {
		return `/collections/${encodeURIComponent(this.collection)}${suffix}`;
	}

	async init({ dimensions }) {
		const existing = await this.#call('GET', this.#path(), undefined, { allow404: true });
		if (existing) {
			const vectors = existing.result?.config?.params?.vectors;
			const size = typeof vectors?.size === 'number' ? vectors.size : undefined;
			if (size !== undefined && size !== dimensions) {
				throw new VectorStoreError(
					`Collection "${this.collection}" holds ${size}-dimensional vectors, the embedding model gives ${dimensions}. Rebuild the index.`,
					{ code: 'dimension_mismatch', existing: size },
				);
			}
		} else {
			await this.#create(dimensions);
		}
		this.dimensions = dimensions;
		this.ready = true;
	}

	async tryOpen() {
		try {
			const existing = await this.#call('GET', this.#path(), undefined, { allow404: true });
			const size = existing?.result?.config?.params?.vectors?.size;
			if (typeof size === 'number') {
				this.dimensions = size;
				this.ready = true;
			}
		} catch {
			// Qdrant is not reachable yet; it is retried when indexing or searching
		}
	}

	async #create(dimensions) {
		await this.#call('PUT', this.#path(), { vectors: { size: dimensions, distance: 'Cosine' } });
	}

	async recreate({ dimensions }) {
		await this.#call('DELETE', this.#path(), undefined, { allow404: true });
		await this.#create(dimensions);
		this.dimensions = dimensions;
		this.ready = true;
	}

	async existing(ids) {
		const result = new Map();
		for (let offset = 0; offset < ids.length; offset += 256) {
			const batch = ids.slice(offset, offset + 256);
			const response = await this.#call('POST', this.#path('/points'), {
				ids: batch.map(uuidFromString),
				with_payload: ['contentHash', 'chunkId'],
				with_vector: false,
			});
			for (const point of response?.result ?? []) {
				if (point.payload?.chunkId) result.set(point.payload.chunkId, point.payload.contentHash ?? null);
			}
		}
		return result;
	}

	async upsert(points) {
		if (points.length === 0) return;
		await this.#call('PUT', `${this.#path('/points')}?wait=true`, {
			points: points.map((point) => ({
				id: uuidFromString(point.id),
				vector: Array.from(point.vector),
				payload: { ...point.payload, chunkId: point.id },
			})),
		});
	}

	async touch(ids, runId) {
		for (let offset = 0; offset < ids.length; offset += 256) {
			await this.#call('POST', `${this.#path('/points/payload')}?wait=true`, {
				payload: { runId },
				points: ids.slice(offset, offset + 256).map(uuidFromString),
			});
		}
	}

	async deleteStale(runId) {
		const before = await this.count();
		await this.#call('POST', `${this.#path('/points/delete')}?wait=true`, {
			filter: { must_not: [{ key: 'runId', match: { value: runId } }] },
		});
		return Math.max(0, before - (await this.count()));
	}

	async search(vector, { limit = 10, minScore } = {}) {
		const body = { vector: Array.from(vector), limit, with_payload: true };
		if (typeof minScore === 'number' && minScore > -1) body.score_threshold = minScore;
		const response = await this.#call('POST', this.#path('/points/search'), body);
		return (response?.result ?? []).map((hit) => ({
			id: hit.payload?.chunkId ?? String(hit.id),
			score: hit.score,
			payload: hit.payload,
		}));
	}

	async count() {
		const response = await this.#call('POST', this.#path('/points/count'), { exact: true }, { allow404: true });
		return response?.result?.count ?? 0;
	}

	async info() {
		let count = 0;
		let dimensions = this.dimensions;
		let reachable = true;
		try {
			const existing = await this.#call('GET', this.#path(), undefined, { allow404: true });
			dimensions = existing?.result?.config?.params?.vectors?.size ?? dimensions;
			count = existing ? await this.count() : 0;
		} catch {
			reachable = false;
		}
		return { kind: this.kind, collection: this.collection, dimensions, count, ready: this.ready, reachable };
	}

	async close() {}
}
