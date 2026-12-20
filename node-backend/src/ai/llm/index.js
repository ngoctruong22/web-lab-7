import { LlmError } from './errors.js';
import { MockProvider } from './mock-provider.js';
import { OllamaProvider } from './ollama-provider.js';

export { LlmError, MockProvider, OllamaProvider };

export function createLlmProvider(config, { fetchImpl } = {}) {
	if (config.provider === 'mock') return new MockProvider();
	return new OllamaProvider({
		baseUrl: config.baseUrl,
		model: config.model,
		temperature: config.temperature,
		numCtx: config.numCtx,
		timeoutMs: config.timeoutMs,
		fetchImpl,
	});
}

/** Runs a chat to completion and returns { text, toolCalls }. */
export async function completeChat(provider, request) {
	let text = '';
	let toolCalls = [];
	for await (const event of provider.chat(request)) {
		if (event.type === 'delta') text += event.text;
		else if (event.type === 'tool_calls') toolCalls = event.calls;
	}
	return { text, toolCalls };
}
