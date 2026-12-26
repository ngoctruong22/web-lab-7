import { join } from 'node:path';
import { createChatDataProvider } from './data/index.js';
import { AgentCli } from './agent/cli.js';
import { SemanticIndex } from './agent/semantic-index.js';
import { BUILTIN_GUIDES_DIR, createSkills, GuideLibrary, loadSkillGuides } from './agent/skills/index.js';
import { AssistantService } from './assistant/assistant-service.js';
import { HistoryStore } from './assistant/history-store.js';
import { createTools } from './assistant/student-tools.js';
import { IdentityVerifier } from './auth/identity-verifier.js';
import { ConcurrencyLimiter } from './concurrency-limiter.js';
import { createLlmProvider } from './llm/index.js';
import { PlaygroundService } from './playground/playground-service.js';
import { createEmbedder } from './rag/embeddings/index.js';
import { IndexingPipeline } from './rag/indexer.js';
import { JobQueue } from './rag/job-queue.js';
import { RagService } from './rag/rag-service.js';
import { createVectorStore } from './rag/vector-store/index.js';
import { RealtimeHub } from './realtime/hub.js';
import { VoiceHub } from './realtime/voice-hub.js';
import { createAiRoutes } from './routes.js';

/** A provider that could not be created (bad CHAT_DATA_MODULE...) reports the reason on use instead of crashing startup. */
function brokenProvider(error) {
	const fail = async () => {
		throw new Error(`Chat data provider is unavailable: ${error.message}`);
	};
	return { id: 'unavailable', describe: fail, messages: fail, getMessage: fail, getMessages: fail };
}

/**
 * Wires the Lab 7 module. `overrides` lets tests (and embedders of this module) replace any part:
 * { provider, llm, embedder, store, verifier, fetchImpl }.
 */
export async function createAiModule({ config, javaApiUrl, javaApiTimeoutMs = 10_000, overrides = {} }) {
	const verifier = overrides.verifier ?? new IdentityVerifier({ javaApiUrl, timeoutMs: javaApiTimeoutMs, fetchImpl: overrides.fetchImpl });

	let provider = overrides.provider;
	if (!provider) {
		try {
			provider = await createChatDataProvider(config.chatData);
		} catch (error) {
			console.error(`Chat data provider could not be created: ${error.message}`);
			provider = brokenProvider(error);
		}
	}

	const llm = overrides.llm ?? createLlmProvider(config.llm, { fetchImpl: overrides.fetchImpl });
	const embedder = overrides.embedder ?? createEmbedder(config.embeddings, { fetchImpl: overrides.fetchImpl });
	const store = overrides.store ?? createVectorStore(config.vectorStore, { fetchImpl: overrides.fetchImpl });
	await store.tryOpen?.();

	const rag = new RagService({ provider, embedder, store, llm, settings: config.rag, chatTitle: config.chatData.chatTitle });
	const pipeline = new IndexingPipeline({
		provider,
		embedder,
		store,
		chunking: { maxChars: config.rag.chunkMaxChars, burstMinutes: config.rag.burstMinutes },
		batchSize: config.embeddings.batchSize,
	});
	const queue = new JobQueue({
		runner: (job, context) => pipeline.run(job.params, context),
		storePath: join(config.dataDir, 'rag', 'jobs.json'),
		maxQueued: config.rag.maxQueuedJobs,
	});
	await queue.init();

	const history = new HistoryStore({
		dir: join(config.dataDir, 'chat'),
		maxConversations: config.assistant.maxConversations,
		maxMessages: config.assistant.maxMessagesPerConversation,
	});
	const playground = new PlaygroundService({ llm });
	const tools = createTools({ settings: config.assistant });

	// The agent: skills (a guide file + handlers each), chosen by meaning, driven through one command-line tool.
	const guideRoots = [{ dir: BUILTIN_GUIDES_DIR, prefix: 'skills' }];
	if (config.assistant.guideDir) guideRoots.push({ dir: config.assistant.guideDir, prefix: '' });
	const library = new GuideLibrary({ roots: guideRoots, embedder, cacheFile: join(config.dataDir, 'agent', 'docs-embeddings.json') });
	const cli = new AgentCli({
		skills: createSkills({ tools, rag, llm, queue, library, settings: config.assistant }),
		guides: await loadSkillGuides(),
		index: new SemanticIndex({ embedder, cacheFile: join(config.dataDir, 'agent', 'skills-embeddings.json') }),
		settings: config.assistant,
	});

	const assistant = new AssistantService({
		llm, rag, playground, history, queue, cli, tools,
		settings: config.assistant,
		chatTitle: config.chatData.chatTitle,
	});
	const limiter = new ConcurrencyLimiter();
	const hub = new RealtimeHub({ queue, verifier, ...overrides.hubOptions });
        const voiceHub = new VoiceHub({ verifier, ...overrides.voiceHubOptions });
	const routes = createAiRoutes({ verifier, rag, queue, assistant, playground, history, provider, limiter, llm });

	return {
		routes,
		hub,
                voiceHub,
		queue,
		rag,
		assistant,
		playground,
		history,
		verifier,
		/**
		 * Attaches every WebSocket endpoint to the HTTP server. Each hub takes the upgrades of its own path and marks
		 * them; the last listener answers 404 to the rest, so a request for an unknown path is refused instead of hanging.
		 */
		attach(server) {
			hub.attach(server);
			voiceHub.attach(server);
			server.on('upgrade', (request, socket) => {
				if (request.upgradeHandled) return;
				socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
				socket.destroy();
			});
		},
		async shutdown() {
			await voiceHub.close();
                        await hub.close();
			await queue.shutdown();
			await store.close?.();
			await provider.close?.();
		},
	};
}
