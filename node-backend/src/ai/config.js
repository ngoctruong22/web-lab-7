import { join } from 'node:path';

/**
 * Configuration of the Lab 7 module (RAG, assistant, playground). Kept apart from ../config.js so the
 * Lab 6 configuration and its tests stay untouched. Every value has a safe default; the service starts
 * without any LLM running (requests then fail with a clear 503 instead of crashing the process).
 */

function readString(env, name, defaultValue) {
	const value = env[name];
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : defaultValue;
}

function readInteger(env, name, defaultValue, minimum, maximum = Number.MAX_SAFE_INTEGER) {
	const raw = env[name];
	if (raw === undefined || raw === '') return defaultValue;
	const value = Number(raw);
	if (!/^\d+$/.test(String(raw)) || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
		throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
	}
	return value;
}

function readSignedInteger(env, name, defaultValue, minimum, maximum) {
	const raw = env[name];
	if (raw === undefined || raw === '') return defaultValue;
	const value = Number(raw);
	if (!/^-?\d+$/.test(String(raw)) || value < minimum || value > maximum) {
		throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
	}
	return value;
}

function readNumber(env, name, defaultValue, minimum, maximum) {
	const raw = env[name];
	if (raw === undefined || raw === '') return defaultValue;
	const value = Number(raw);
	if (!Number.isFinite(value) || value < minimum || value > maximum) {
		throw new Error(`${name} must be a number between ${minimum} and ${maximum}`);
	}
	return value;
}

function readChoice(env, name, defaultValue, choices) {
	const value = readString(env, name, defaultValue);
	if (!choices.includes(value)) {
		throw new Error(`${name} must be one of: ${choices.join(', ')}`);
	}
	return value;
}

function readHttpUrl(env, name, defaultValue) {
	const value = readString(env, name, defaultValue);
	let parsed;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error(`${name} must be a valid HTTP(S) URL`);
	}
	if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
		throw new Error(`${name} must be an HTTP(S) URL without credentials`);
	}
	return parsed.toString().replace(/\/+$/, '');
}

export function loadAiConfig(env = process.env) {
	const dataDir = readString(env, 'AI_DATA_DIR', './data');
	const llmProvider = readChoice(env, 'LLM_PROVIDER', 'ollama', ['ollama', 'openai', 'mock']);
	const embeddingProvider = readChoice(env, 'EMBEDDING_PROVIDER', 'ollama', ['ollama', 'openai', 'hash']);

	return Object.freeze({
		enabled: readChoice(env, 'AI_ENABLED', 'true', ['true', 'false']) === 'true',
		dataDir,

		llm: Object.freeze({
			provider: llmProvider,
			baseUrl: readHttpUrl(env, 'LLM_URL', readString(env, 'OLLAMA_URL', 'http://127.0.0.1:11434')),
			model: readString(env, 'LLM_MODEL', 'qwen2.5:7b-instruct'),
			temperature: readNumber(env, 'LLM_TEMPERATURE', 0.2, 0, 2),
			numCtx: readInteger(env, 'LLM_NUM_CTX', 8192, 512, 131_072),
			timeoutMs: readInteger(env, 'LLM_TIMEOUT_MS', 180_000, 1_000),
		}),

		embeddings: Object.freeze({
			provider: embeddingProvider,
			baseUrl: readHttpUrl(env, 'EMBEDDING_URL', readString(env, 'OLLAMA_URL', 'http://127.0.0.1:11434')),
			// bge-m3: multilingual (Russian included), 1024 dimensions, no query/passage prefixes needed.
			model: readString(env, 'EMBEDDING_MODEL', 'bge-m3'),
			batchSize: readInteger(env, 'EMBED_BATCH_SIZE', 16, 1, 256),
			timeoutMs: readInteger(env, 'EMBED_TIMEOUT_MS', 120_000, 1_000),
		}),

		vectorStore: Object.freeze({
			kind: readChoice(env, 'VECTOR_STORE', 'local', ['local', 'qdrant']),
			dir: readString(env, 'VECTOR_STORE_DIR', join(dataDir, 'vectors')),
			qdrantUrl: readHttpUrl(env, 'QDRANT_URL', 'http://127.0.0.1:6333'),
			qdrantCollection: readString(env, 'QDRANT_COLLECTION', 'telegram_chat'),
			qdrantApiKey: readString(env, 'QDRANT_API_KEY', ''),
		}),

		chatData: Object.freeze({
			// mock | jsonl | telegram-export | module   (see src/ai/data/README.md)
			provider: readChoice(env, 'CHAT_DATA_PROVIDER', 'mock', ['mock', 'jsonl', 'telegram-export', 'module']),
			path: readString(env, 'CHAT_DATA_PATH', ''),
			modulePath: readString(env, 'CHAT_DATA_MODULE', ''),
			chatId: readString(env, 'CHAT_ID', 'vyazma-baraholka'),
			chatTitle: readString(env, 'CHAT_TITLE', 'ВЯЗЬМА БАРАХОЛКА'),
			mockMessages: readInteger(env, 'CHAT_MOCK_MESSAGES', 600, 10, 50_000),
			// Telegram Desktop export (CHAT_DATA_PROVIDER=telegram-export), see docs/lab7/TELEGRAM_MODULE.md
			telegramUtcOffsetMinutes: readSignedInteger(env, 'TELEGRAM_UTC_OFFSET_MINUTES', 0, -720, 840),
			telegramDateSource: readChoice(env, 'TELEGRAM_DATE_SOURCE', 'unixtime', ['unixtime', 'date']),
			telegramStrict: readChoice(env, 'TELEGRAM_STRICT', 'false', ['true', 'false']) === 'true',
			telegramChat: readString(env, 'TELEGRAM_CHAT', ''),
		}),

		rag: Object.freeze({
			chunkMaxChars: readInteger(env, 'CHUNK_MAX_CHARS', 900, 200, 8_000),
			burstMinutes: readInteger(env, 'CHUNK_BURST_MINUTES', 3, 0, 120),
			topK: readInteger(env, 'RAG_TOP_K', 6, 1, 20),
			minScore: readNumber(env, 'RAG_MIN_SCORE', 0.35, 0, 1),
			relativeCutoff: readNumber(env, 'RAG_RELATIVE_CUTOFF', 0.7, 0, 1),
			contextMaxChars: readInteger(env, 'RAG_CONTEXT_MAX_CHARS', 6_000, 500, 60_000),
			maxQueuedJobs: readInteger(env, 'RAG_MAX_QUEUED_JOBS', 5, 1, 50),
		}),

		assistant: Object.freeze({
			agentName: readString(env, 'ASSISTANT_NAME', 'Stupid'),
			historyMaxChars: readInteger(env, 'ASSISTANT_HISTORY_CHARS', 8_000, 500, 100_000),
			maxToolRounds: readInteger(env, 'ASSISTANT_MAX_TOOL_ROUNDS', 4, 1, 10),
			maxConversations: readInteger(env, 'ASSISTANT_MAX_CONVERSATIONS', 30, 1, 500),
			maxMessagesPerConversation: readInteger(env, 'ASSISTANT_MAX_MESSAGES', 200, 10, 5_000),
			statsMaxRows: readInteger(env, 'ASSISTANT_STATS_MAX_ROWS', 3_000, 100, 20_000),
			// How the assistant decides what to do (docs/lab7/AGENT_CLI.md):
			//   cli    the model works through one command-line tool and sees only the few skills that fit the request
			//   tools  the older mode: every read-only tool is described to the model up front
			mode: readChoice(env, 'ASSISTANT_MODE', 'cli', ['cli', 'tools']),
			// tool = native function calling with a tiny schema; text = no schema at all, the model writes "$ command" lines
			agentProtocol: readChoice(env, 'AGENT_PROTOCOL', 'tool', ['tool', 'text']),
			// semantic = embed the request and show the top skills; all = show every skill name (fine for a few skills)
			agentSkillSelection: readChoice(env, 'AGENT_SKILL_SELECTION', 'semantic', ['semantic', 'all']),
			agentSkillTopK: readInteger(env, 'AGENT_SKILL_TOP_K', 4, 1, 8),
			agentMaxRounds: readInteger(env, 'AGENT_MAX_ROUNDS', 6, 1, 12),
			agentContextChars: readInteger(env, 'AGENT_CONTEXT_CHARS', 12_000, 2_000, 200_000),
			agentOutputChars: readInteger(env, 'AGENT_OUTPUT_CHARS', 1_800, 300, 20_000),
			agentMaxTokens: readInteger(env, 'AGENT_MAX_TOKENS', 3_072, 256, 32_768),
			// extra folder of guides (md/txt) for `docs search`; the skill guides are always included
			guideDir: readString(env, 'GUIDE_DIR', ''),
		}),
	});
}
