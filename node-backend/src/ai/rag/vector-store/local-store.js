import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dot, normalize } from './vector-math.js';
import { VectorStoreError } from './errors.js';

/**
 * Zero-dependency vector store: vectors in memory, persisted next to the data:
 *   meta.json       { version, dimensions }
 *   points.ndjson   one { id, payload } per line
 *   vectors.f32     Float32 rows in the same order
 * Search is an exact brute-force cosine scan (vectors are normalised on insert), which is fast for the
 * tens of thousands of chunks of a chat (50k x 1024 floats ~ 200 MB scan ~ tens of ms) and needs no server.
 * Re-upserted ids leave dead rows in the files; deleteStale() (end of every indexing run) rewrites them compactly.
 * Appends are crash-safe: on load the shorter of the two files wins and a torn last line is ignored.
 * It implements the same contract as the Qdrant store, so switching is a configuration change.
 */
export class LocalVectorStore {
	constructor({ dir }) {
		this.kind = 'local';
		this.dir = dir;
		this.dimensions = null;
		this.ids = [];
		this.payloads = [];
		this.vectors = [];
		this.index = new Map();
		this.ready = false;
	}

	get collection() {
		return this.dir;
	}

	#path(name) {
		return join(this.dir, name);
	}

	async init({ dimensions }) {
		await mkdir(this.dir, { recursive: true });
		let meta = null;
		try {
			meta = JSON.parse(await readFile(this.#path('meta.json'), 'utf8'));
		} catch {
			meta = null;
		}
		if (meta && meta.dimensions !== dimensions) {
			throw new VectorStoreError(
				`Store holds ${meta.dimensions}-dimensional vectors, the embedding model gives ${dimensions}. Rebuild the index.`,
				{ code: 'dimension_mismatch', existing: meta.dimensions },
			);
		}
		this.dimensions = dimensions;
		if (!meta) await this.#writeMeta();
		await this.#load();
		this.ready = true;
	}

	/** Opens an existing index at startup without knowing the embedding model (dimensions come from the stored meta). */
	async tryOpen() {
		try {
			const meta = JSON.parse(await readFile(this.#path('meta.json'), 'utf8'));
			if (Number.isInteger(meta.dimensions)) await this.init({ dimensions: meta.dimensions });
		} catch {
			// nothing indexed yet
		}
	}

	async recreate({ dimensions }) {
		await rm(this.dir, { recursive: true, force: true });
		this.#reset();
		this.dimensions = null;
		await this.init({ dimensions });
	}

	#reset() {
		this.ids = [];
		this.payloads = [];
		this.vectors = [];
		this.index = new Map();
	}

	async #writeMeta() {
		await writeFile(this.#path('meta.json'), JSON.stringify({ version: 1, dimensions: this.dimensions }));
	}

	async #load() {
		this.#reset();
		let lines = [];
		let buffer = Buffer.alloc(0);
		try {
			lines = (await readFile(this.#path('points.ndjson'), 'utf8')).split('\n');
			buffer = await readFile(this.#path('vectors.f32'));
		} catch {
			return;
		}
		const rowBytes = this.dimensions * 4;
		const rows = Math.floor(buffer.byteLength / rowBytes);
		let row = 0;
		for (const line of lines) {
			if (line === '' || row >= rows) continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				break; // torn last line
			}
			const vector = new Float32Array(this.dimensions);
			for (let i = 0; i < this.dimensions; i += 1) vector[i] = buffer.readFloatLE(row * rowBytes + i * 4);
			this.#put(record.id, record.payload, vector);
			row += 1;
		}
	}

	#put(id, payload, vector) {
		const existing = this.index.get(id);
		if (existing !== undefined) {
			this.payloads[existing] = payload;
			this.vectors[existing] = vector;
			return;
		}
		this.index.set(id, this.ids.length);
		this.ids.push(id);
		this.payloads.push(payload);
		this.vectors.push(vector);
	}

	#assertReady() {
		if (!this.ready) throw new VectorStoreError('Vector store is not initialised', { code: 'not_ready' });
	}

	async existing(ids) {
		this.#assertReady();
		const result = new Map();
		for (const id of ids) {
			const row = this.index.get(id);
			if (row !== undefined) result.set(id, this.payloads[row]?.contentHash ?? null);
		}
		return result;
	}

	async upsert(points) {
		this.#assertReady();
		if (points.length === 0) return;
		const lines = [];
		const buffer = Buffer.alloc(points.length * this.dimensions * 4);
		points.forEach((point, pointIndex) => {
			if (point.vector.length !== this.dimensions) {
				throw new VectorStoreError(`Vector has ${point.vector.length} dimensions, expected ${this.dimensions}`, { code: 'dimension_mismatch' });
			}
			const vector = normalize(point.vector);
			vector.forEach((value, i) => buffer.writeFloatLE(value, (pointIndex * this.dimensions + i) * 4));
			lines.push(JSON.stringify({ id: point.id, payload: point.payload }));
			this.#put(point.id, point.payload, vector);
		});
		// vectors first: a crash between the two appends leaves unreferenced bytes, never a dangling line
		await appendFile(this.#path('vectors.f32'), buffer);
		await appendFile(this.#path('points.ndjson'), `${lines.join('\n')}\n`);
	}

	/** Marks already-indexed, unchanged points as belonging to the current run so deleteStale keeps them. */
	async touch(ids, runId) {
		this.#assertReady();
		for (const id of ids) {
			const row = this.index.get(id);
			if (row !== undefined) this.payloads[row] = { ...this.payloads[row], runId };
		}
	}

	async deleteStale(runId) {
		this.#assertReady();
		const keep = [];
		for (let row = 0; row < this.ids.length; row += 1) {
			if (this.payloads[row]?.runId === runId) keep.push(row);
		}
		const removed = this.ids.length - keep.length;
		const ids = keep.map((row) => this.ids[row]);
		const payloads = keep.map((row) => this.payloads[row]);
		const vectors = keep.map((row) => this.vectors[row]);
		this.#reset();
		ids.forEach((id, i) => this.#put(id, payloads[i], vectors[i]));
		await this.#rewrite();
		return removed;
	}

	async #rewrite() {
		const buffer = Buffer.alloc(this.ids.length * this.dimensions * 4);
		this.vectors.forEach((vector, row) => {
			vector.forEach((value, i) => buffer.writeFloatLE(value, (row * this.dimensions + i) * 4));
		});
		const lines = this.ids.map((id, row) => JSON.stringify({ id, payload: this.payloads[row] }));
		await writeFile(this.#path('vectors.f32.tmp'), buffer);
		await writeFile(this.#path('points.ndjson.tmp'), lines.length > 0 ? `${lines.join('\n')}\n` : '');
		await rename(this.#path('vectors.f32.tmp'), this.#path('vectors.f32'));
		await rename(this.#path('points.ndjson.tmp'), this.#path('points.ndjson'));
	}

	async search(vector, { limit = 10, minScore = -1 } = {}) {
		this.#assertReady();
		if (vector.length !== this.dimensions) {
			throw new VectorStoreError(`Query has ${vector.length} dimensions, expected ${this.dimensions}`, { code: 'dimension_mismatch' });
		}
		const query = normalize(vector);
		const scored = [];
		for (let row = 0; row < this.vectors.length; row += 1) {
			const score = dot(query, this.vectors[row]);
			if (score >= minScore) scored.push({ row, score });
		}
		scored.sort((a, b) => b.score - a.score);
		return scored.slice(0, limit).map(({ row, score }) => ({ id: this.ids[row], score, payload: this.payloads[row] }));
	}

	async count() {
		return this.ids.length;
	}

	async info() {
		return { kind: this.kind, collection: this.dir, dimensions: this.dimensions, count: this.ids.length, ready: this.ready };
	}

	async close() {}
}
