import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const STOPWORDS = new Set([
	'the', 'and', 'for', 'with', 'this', 'that', 'what', 'how', 'can', 'you', 'please',
	'и', 'в', 'на', 'по', 'для', 'что', 'как', 'мне', 'это', 'не', 'из', 'или', 'пожалуйста',
	'la', 'va', 'cua', 'cho', 'toi', 'nay', 'hay', 'gi', 'nhe', 'di', 'cai', 'mot',
]);

const sha1 = (text) => createHash('sha1').update(text).digest('hex');

function tokens(text) {
	return (text.toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [])
		.filter((token) => token.length > 1 && !STOPWORDS.has(token))
		.map((token) => (token.length > 5 ? token.slice(0, 5) : token));
}

function normalize(vector) {
	let norm = 0;
	for (const value of vector) norm += value * value;
	norm = Math.sqrt(norm) || 1;
	return Float32Array.from(vector, (value) => value / norm);
}

/**
 * A small in-memory search index used to hand the model only what it needs: which SKILLS fit a request
 * (a handful out of dozens) and which paragraphs of the guides answer a question.
 *
 *  - Semantic: the texts are embedded with the project's embedder (bge-m3 understands that "đổi sang nền tối",
 *    "включи тёмную тему" and "dark mode" mean one thing). Vectors are cached on disk by content hash, so a restart
 *    does not re-embed anything that did not change.
 *  - Lexical fallback: if the embedding service is down the same search still answers (shared words weighted
 *    by rarity). The agent never fails just because embeddings are unavailable.
 */
export class SemanticIndex {
	constructor({ embedder, cacheFile = null, retryMs = 30_000, batchSize = 16 }) {
		this.embedder = embedder;
		this.cacheFile = cacheFile;
		this.retryMs = retryMs;
		this.batchSize = batchSize;
		this.items = [];
		this.vectors = null;
		this.docTokens = [];
		this.idf = new Map();
		this.lastAttempt = 0;
		this.lastError = null;
		this.cache = null;
	}

	/** Replaces the content. Embeds lazily on the first search, so building is instant and cannot fail. */
	setItems(items) {
		this.items = items;
		this.vectors = null;
		this.lastAttempt = 0;
		this.docTokens = items.map((item) => tokens(item.text));
		const df = new Map();
		for (const list of this.docTokens) for (const token of new Set(list)) df.set(token, (df.get(token) ?? 0) + 1);
		this.idf = new Map([...df].map(([token, count]) => [token, Math.log(1 + items.length / count)]));
	}

	get mode() {
		return this.vectors ? 'semantic' : 'lexical';
	}

	async #loadCache() {
		if (this.cache) return;
		this.cache = {};
		if (!this.cacheFile) return; // no file: vectors live in memory only
		try {
			const stored = JSON.parse(await readFile(this.cacheFile, 'utf8'));
			if (stored && typeof stored === 'object') this.cache = stored;
		} catch {
			// first run or unreadable: start empty
		}
	}

	async #saveCache() {
		if (!this.cacheFile || !this.cache) return;
		try {
			await mkdir(dirname(this.cacheFile), { recursive: true });
			const temporary = `${this.cacheFile}.tmp`;
			await writeFile(temporary, JSON.stringify(this.cache));
			await rename(temporary, this.cacheFile);
		} catch {
			// the cache is an optimisation
		}
	}

	async #ensureVectors(signal) {
		if (this.vectors || this.items.length === 0) return;
		if (Date.now() - this.lastAttempt < this.retryMs && this.lastError) return;
		this.lastAttempt = Date.now();
		try {
			await this.#loadCache();
			const model = this.embedder.name ?? 'embedder';
			const keys = this.items.map((item) => `${model}:${sha1(item.text)}`);
			const missing = keys.map((key, index) => index).filter((index) => !this.cache?.[keys[index]]);
			for (let offset = 0; offset < missing.length; offset += this.batchSize) {
				const batch = missing.slice(offset, offset + this.batchSize);
				const embedded = await this.embedder.embed(batch.map((index) => this.items[index].text), { signal });
				batch.forEach((index, position) => {
					this.cache[keys[index]] = Array.from(embedded[position], (value) => Math.round(value * 1e5) / 1e5);
				});
			}
			if (missing.length > 0) await this.#saveCache();
			this.vectors = keys.map((key) => normalize(this.cache[key]));
			this.lastError = null;
		} catch (error) {
			if (signal?.aborted) throw error;
			this.vectors = null;
			this.lastError = error;
		}
	}

	/**
	 * Best first. With embeddings the two rankings (by meaning, by shared words) are fused by reciprocal rank:
	 * meaning finds "make it bigger" -> appearance without a shared word, words find "RAG" or "M3101" that an
	 * embedding may blur, and neither scale needs tuning. Without embeddings only the word ranking is used.
	 * @returns {Promise<Array<{ item: object, score: number, via: 'hybrid'|'lexical', similarity?: number }>>}
	 */
	async search(query, { limit = 4, minScore = -1, signal } = {}) {
		if (this.items.length === 0 || typeof query !== 'string' || query.trim() === '') return [];
		await this.#ensureVectors(signal);
		const lexical = this.#lexicalScores(query);

		if (this.vectors) {
			try {
				const [embedded] = await this.embedder.embed([query], { signal });
				const vector = normalize(embedded);
				const similarity = this.vectors.map((stored) => {
					let score = 0;
					for (let i = 0; i < vector.length; i += 1) score += vector[i] * stored[i];
					return score;
				});
				const semanticRank = ranks(similarity, () => true);
				const lexicalRank = ranks(lexical, (value) => value > 0);
				return this.items
					.map((item, index) => ({
						item,
						similarity: similarity[index],
						score: 1 / (FUSION_K + semanticRank[index]) + (lexicalRank[index] === null ? 0 : 1 / (FUSION_K + lexicalRank[index])),
						via: 'hybrid',
					}))
					.filter((hit) => hit.similarity >= minScore)
					.sort((a, b) => b.score - a.score)
					.slice(0, limit);
			} catch (error) {
				if (signal?.aborted) throw error;
				this.vectors = null;
				this.lastError = error;
				this.lastAttempt = Date.now();
			}
		}
		return this.items
			.map((item, index) => ({ item, score: lexical[index], via: 'lexical' }))
			.filter((hit) => hit.score > 0)
			.sort((a, b) => b.score - a.score)
			.slice(0, limit);
	}

	#lexicalScores(query) {
		const wanted = new Set(tokens(query));
		return this.items.map((_item, index) => {
			const list = this.docTokens[index];
			let score = 0;
			for (const token of new Set(list)) if (wanted.has(token)) score += this.idf.get(token) ?? 0;
			return score / (1 + Math.log(1 + list.length));
		});
	}
}

const FUSION_K = 20;

/** Rank (1 = best) of every item among those that pass `keep`; null for the others. */
function ranks(scores, keep) {
	const order = scores.map((score, index) => ({ score, index })).filter((entry) => keep(entry.score)).sort((a, b) => b.score - a.score);
	const result = scores.map(() => null);
	order.forEach((entry, position) => {
		result[entry.index] = position + 1;
	});
	return result;
}
