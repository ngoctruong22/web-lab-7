export function createSystemSkill({ llm, rag, queue }) {
	return {
		name: 'system',
		commands: [
			{ name: 'whoami', usage: 'system whoami', run: (_args, ctx) => `${ctx.identity.username}, role ${ctx.identity.role}` },
			{
				name: 'status',
				usage: 'system status',
				async run() {
					const [health, index] = await Promise.all([llm.health().catch((error) => ({ ok: false, detail: error.message })), rag.describeIndex().catch(() => null)]);
					const job = queue.latest();
					return [
						`language model: ${llm.name} - ${health.ok ? 'ready' : `unavailable (${health.detail})`}`,
						index ? `embeddings: ${index.embedding.model}${index.embedding.semantic ? '' : ' (not semantic)'}` : 'embeddings: unknown',
						index ? `chat index: ${index.store.kind}, ${index.store.count ?? 0} fragments` : 'chat index: unavailable',
						job ? `last indexing: ${job.state}` : 'indexing has not run',
					].join('\n');
				},
			},
		],
	};
}
