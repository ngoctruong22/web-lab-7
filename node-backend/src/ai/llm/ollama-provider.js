import { LlmError } from './errors.js';

/**
 * Local LLM through Ollama's /api/chat (NDJSON streaming).
 *
 * chat({ messages, tools?, format?, signal }) is an async generator of
 *   { type: 'delta', text }                       a piece of the answer
 *   { type: 'tool_calls', calls: [{ name, arguments }] }
 *   { type: 'done', stats }
 * `format: 'json'` (or a JSON schema) switches on Ollama's constrained JSON output.
 */
export class OllamaProvider {
	constructor({ baseUrl, model, temperature = 0.2, numCtx = 8192, timeoutMs = 180_000, fetchImpl = fetch }) {
		this.kind = 'ollama';
		this.baseUrl = baseUrl;
		this.model = model;
		this.temperature = temperature;
		this.numCtx = numCtx;
		this.timeoutMs = timeoutMs;
		this.fetchImpl = fetchImpl;
	}

	get name() {
		return `ollama/${this.model}`;
	}

	async health({ signal } = {}) {
		try {
			const response = await this.fetchImpl(`${this.baseUrl}/api/tags`, {
				signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3_000)]) : AbortSignal.timeout(3_000),
			});
			if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
			const body = await response.json();
			const installed = (body.models ?? []).map((item) => item.name);
			const base = this.model.includes(':') ? this.model : `${this.model}:latest`;
			const present = installed.includes(this.model) || installed.includes(base);
			return { ok: present, detail: present ? 'ready' : `model "${this.model}" is not pulled (ollama pull ${this.model})`, installed };
		} catch {
			return { ok: false, detail: `Ollama is unreachable (${this.baseUrl})` };
		}
	}

	async *chat({ messages, tools, format, signal, temperature, maxTokens }) {
		const body = {
			model: this.model,
			messages: messages.map(toOllamaMessage),
			stream: true,
			options: { temperature: temperature ?? this.temperature, num_ctx: this.numCtx },
		};
		if (maxTokens) body.options.num_predict = maxTokens;
		if (tools?.length) body.tools = tools.map((tool) => ({ type: 'function', function: tool }));
		if (format) body.format = format;

		const timeout = AbortSignal.timeout(this.timeoutMs);
		let response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
		} catch (error) {
			if (signal?.aborted) throw signal.reason ?? error;
			throw new LlmError(
				timeout.aborted ? 'The language model did not answer in time' : `The language model is unreachable (${this.baseUrl}). Is Ollama running?`,
				{ statusCode: timeout.aborted ? 504 : 503, cause: error },
			);
		}
		if (!response.ok) {
			const detail = (await response.text().catch(() => '')).slice(0, 300);
			const hint = response.status === 404 ? ` Run "ollama pull ${this.model}".` : '';
			throw new LlmError(`The language model returned HTTP ${response.status}.${hint} ${detail}`.trim(), { statusCode: response.status === 404 ? 503 : 502 });
		}

		const decoder = new TextDecoder();
		let buffer = '';
		const calls = [];
		try {
			for await (const chunk of response.body) {
				buffer += decoder.decode(chunk, { stream: true });
				let newline;
				while ((newline = buffer.indexOf('\n')) !== -1) {
					const line = buffer.slice(0, newline).trim();
					buffer = buffer.slice(newline + 1);
					if (line === '') continue;
					const event = parseLine(line);
					if (event.error) throw new LlmError(`The language model reported an error: ${event.error}`);
					const message = event.message;
					if (message?.content) yield { type: 'delta', text: message.content };
					for (const call of message?.tool_calls ?? []) {
						calls.push({ name: call.function?.name, arguments: parseArguments(call.function?.arguments) });
					}
					if (event.done) {
						if (calls.length > 0) yield { type: 'tool_calls', calls };
						yield { type: 'done', stats: { evalCount: event.eval_count, promptEvalCount: event.prompt_eval_count, totalDurationMs: event.total_duration ? Math.round(event.total_duration / 1e6) : undefined } };
						return;
					}
				}
			}
		} catch (error) {
			if (signal?.aborted) throw signal.reason ?? error;
			if (error instanceof LlmError) throw error;
			throw new LlmError(timeout.aborted ? 'The language model did not answer in time' : 'The connection to the language model was interrupted', { statusCode: 504, cause: error });
		}
		if (calls.length > 0) yield { type: 'tool_calls', calls };
		yield { type: 'done', stats: {} };
	}
}

function parseLine(line) {
	try {
		return JSON.parse(line);
	} catch {
		throw new LlmError('The language model returned an unreadable stream');
	}
}

function parseArguments(value) {
	if (typeof value === 'string') {
		try {
			return JSON.parse(value);
		} catch {
			return {};
		}
	}
	return value && typeof value === 'object' ? value : {};
}

function toOllamaMessage(message) {
	if (message.role === 'tool') return { role: 'tool', tool_name: message.name, content: message.content };
	if (message.role === 'assistant' && message.toolCalls?.length) {
		return {
			role: 'assistant',
			content: message.content ?? '',
			tool_calls: message.toolCalls.map((call) => ({ function: { name: call.name, arguments: call.arguments } })),
		};
	}
	return { role: message.role, content: message.content };
}
