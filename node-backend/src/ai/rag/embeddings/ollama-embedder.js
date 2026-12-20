export class EmbeddingError extends Error {
	constructor(message, { statusCode = 502, cause } = {}) {
		super(message, { cause });
		this.name = 'EmbeddingError';
		this.statusCode = statusCode;
	}
}

/**
 * Embeddings through Ollama's POST /api/embed. Default model: bge-m3 (multilingual, strong on Russian,
 * 1024 dimensions). Texts are sent in batches by the caller; this class only retries transient failures.
 */
export class OllamaEmbedder {
	constructor({ baseUrl, model, timeoutMs = 120_000, retries = 2, fetchImpl = fetch }) {
		this.kind = 'ollama';
		this.baseUrl = baseUrl;
		this.model = model;
		this.timeoutMs = timeoutMs;
		this.retries = retries;
		this.fetchImpl = fetchImpl;
		this.dimensions = null;
		this.semantic = true;
	}

	get name() {
		return `ollama/${this.model}`;
	}

	async embed(texts, { signal } = {}) {
		if (texts.length === 0) return [];
		let lastError;
		for (let attempt = 0; attempt <= this.retries; attempt += 1) {
			signal?.throwIfAborted();
			try {
				return await this.#request(texts, signal);
			} catch (error) {
				lastError = error;
				if (signal?.aborted || error.statusCode === 404 || error.statusCode === 400) throw error;
				await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
			}
		}
		throw lastError;
	}

	async #request(texts, signal) {
		const timeout = AbortSignal.timeout(this.timeoutMs);
		let response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}/api/embed`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ model: this.model, input: texts, truncate: true }),
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
		} catch (error) {
			if (signal?.aborted) throw signal.reason ?? error;
			throw new EmbeddingError(
				timeout.aborted ? 'Embedding request timed out' : `Embedding service is unreachable (${this.baseUrl})`,
				{ statusCode: timeout.aborted ? 504 : 503, cause: error },
			);
		}
		if (!response.ok) {
			const detail = (await response.text().catch(() => '')).slice(0, 300);
			const hint = response.status === 404 ? ` Model "${this.model}" may be missing: run "ollama pull ${this.model}".` : '';
			throw new EmbeddingError(`Embedding service returned HTTP ${response.status}.${hint} ${detail}`.trim(), { statusCode: response.status });
		}
		const body = await response.json().catch(() => null);
		const embeddings = body?.embeddings;
		if (!Array.isArray(embeddings) || embeddings.length !== texts.length || !Array.isArray(embeddings[0])) {
			throw new EmbeddingError('Embedding service returned an unexpected response');
		}
		this.dimensions ??= embeddings[0].length;
		return embeddings;
	}

	/** Learns the vector size with one tiny request. */
	async probe({ signal } = {}) {
		if (this.dimensions) return this.dimensions;
		await this.embed(['dimension probe'], { signal });
		return this.dimensions;
	}
}
