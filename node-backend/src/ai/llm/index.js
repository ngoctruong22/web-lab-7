import { LlmError } from './errors.js';
import { MockProvider } from './mock-provider.js';
import { OllamaProvider } from './ollama-provider.js';
import { OpenAiProvider } from './openai-provider.js';

export { LlmError, MockProvider, OllamaProvider, OpenAiProvider };

export function createLlmProvider(config, { fetchImpl } = {}) {
	if (config.provider === 'mock') return new MockProvider();
	if (config.provider === 'openai') {
		return new OpenAiProvider({
			baseUrl: config.baseUrl,
			model: config.model,
			temperature: config.temperature,
			timeoutMs: config.timeoutMs,
			fetchImpl,
		});
	}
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
