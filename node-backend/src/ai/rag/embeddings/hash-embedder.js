import { createHash } from 'node:crypto';

/**
 * Deterministic feature-hashing embedder (word unigrams/bigrams + character trigrams, signed hashing,
 * L2 normalised). No model, no network: it lets the whole pipeline run in tests, in CI and on a laptop
 * without Ollama. It matches shared vocabulary and word forms ("велосипед" ~ "велосипеда"), it does NOT
 * understand synonyms: use the Ollama embedder for real semantic search.
 */
function hash32(value) {
	return createHash('md5').update(value).digest().readUInt32LE(0);
}

function tokenize(text) {
	return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export class HashingEmbedder {
	constructor({ dimensions = 384 } = {}) {
		this.kind = 'hash';
		this.dimensions = dimensions;
		this.semantic = false;
		this.model = `feature-hashing-${dimensions}`;
		this.cache = new Map();
	}

	get name() {
		return `hash/${this.model}`;
	}

	#vectorize(text) {
		const cached = this.cache.get(text);
		if (cached) return cached;
		const vector = new Array(this.dimensions).fill(0);
		const add = (feature, weight) => {
			const h = hash32(feature);
			vector[h % this.dimensions] += (h & 0x80000000 ? -1 : 1) * weight;
		};
		const tokens = tokenize(text);
		tokens.forEach((token, index) => {
			add(`w:${token}`, 1);
			if (index > 0) add(`b:${tokens[index - 1]} ${token}`, 0.6);
			// stems: the first 5 letters survive Russian case endings
			if (token.length > 5) add(`s:${token.slice(0, 5)}`, 0.8);
			const padded = `^${token}$`;
			for (let i = 0; i + 3 <= padded.length; i += 1) add(`c:${padded.slice(i, i + 3)}`, 0.35);
		});
		let norm = 0;
		for (const value of vector) norm += value * value;
		norm = Math.sqrt(norm) || 1;
		const normalized = vector.map((value) => value / norm);
		if (this.cache.size > 5_000) this.cache.clear();
		this.cache.set(text, normalized);
		return normalized;
	}

	async embed(texts, { signal } = {}) {
		signal?.throwIfAborted();
		return texts.map((text) => this.#vectorize(text));
	}

	async probe() {
		return this.dimensions;
	}
}
