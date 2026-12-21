import { EmbeddingError } from './ollama-embedder.js';

export class OpenAiEmbedder {
	constructor({ baseUrl, model, timeoutMs = 120_000, fetchImpl = fetch }) {
		this.kind = 'openai';
		this.baseUrl = baseUrl.replace(/\/+$/, '');
		this.model = model;
		this.timeoutMs = timeoutMs;
		this.fetchImpl = fetchImpl;
		this.dimensions = null;
		this.semantic = true;
	}

	get name() {
		return `llamacpp/${this.model}`;
	}

	async embed(texts, { signal } = {}) {
		if (texts.length === 0) return [];
		const timeout = AbortSignal.timeout(this.timeoutMs);
		let response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}/v1/embeddings`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ model: this.model, input: texts }),
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
		} catch (error) {
			if (signal?.aborted) throw signal.reason ?? error;
			throw new EmbeddingError(`llama-server embedding unreachable (${this.baseUrl})`, { statusCode: 503, cause: error });
		}
		if (!response.ok) {
			throw new EmbeddingError(`llama-server embedding HTTP ${response.status}`, { statusCode: response.status });
		}
		const body = await response.json();
		const sorted = (body?.data ?? []).sort((a, b) => a.index - b.index);
		const embeddings = sorted.map((item) => item.embedding);
		if (embeddings.length !== texts.length || !Array.isArray(embeddings[0])) {
			throw new EmbeddingError('Unexpected embedding response');
		}
		this.dimensions ??= embeddings[0].length;
		return embeddings;
	}

	async probe({ signal } = {}) {
		if (this.dimensions) return this.dimensions;
		await this.embed(['dimension probe'], { signal });
		return this.dimensions;
	}
}
