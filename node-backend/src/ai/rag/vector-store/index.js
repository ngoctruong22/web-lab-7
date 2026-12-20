import { LocalVectorStore } from './local-store.js';
import { QdrantVectorStore } from './qdrant-store.js';

export { LocalVectorStore, QdrantVectorStore };
export { VectorStoreError } from './errors.js';

export function createVectorStore(config, { fetchImpl } = {}) {
	if (config.kind === 'qdrant') {
		return new QdrantVectorStore({
			url: config.qdrantUrl,
			collection: config.qdrantCollection,
			apiKey: config.qdrantApiKey,
			fetchImpl,
		});
	}
	return new LocalVectorStore({ dir: config.dir });
}
