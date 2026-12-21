import { HashingEmbedder } from './hash-embedder.js';
import { OllamaEmbedder } from './ollama-embedder.js';
import { OpenAiEmbedder } from './openai-embedder.js';

export { HashingEmbedder, OllamaEmbedder };
export { EmbeddingError } from './ollama-embedder.js';

export function createEmbedder(config, { fetchImpl } = {}) {
	if (config.provider === 'hash') return new HashingEmbedder();
	if (config.provider === 'openai') return new OpenAiEmbedder(config);
	return new OllamaEmbedder({
		baseUrl: config.baseUrl,
		model: config.model,
		timeoutMs: config.timeoutMs,
		fetchImpl,
	});
}
