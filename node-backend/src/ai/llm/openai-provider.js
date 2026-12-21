import { LlmError } from './errors.js';

export class OpenAiProvider {
	constructor({ baseUrl, model, temperature = 0.2, timeoutMs = 180_000, fetchImpl = fetch }) {
		this.kind = 'openai';
		this.baseUrl = baseUrl.replace(/\/+$/, '');
		this.model = model;
		this.temperature = temperature;
		this.timeoutMs = timeoutMs;
		this.fetchImpl = fetchImpl;
	}

	get name() {
		return `llamacpp/${this.model}`;
	}

	async health({ signal } = {}) {
		try {
			const res = await this.fetchImpl(`${this.baseUrl}/health`, {
				signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3_000)]) : AbortSignal.timeout(3_000),
			});
			return { ok: res.ok, detail: res.ok ? 'ready' : `HTTP ${res.status}` };
		} catch {
			return { ok: false, detail: `llama-server unreachable (${this.baseUrl})` };
		}
	}

	async *chat({ messages, tools, format, signal, temperature, maxTokens, toolChoice }) {
		const body = {
			model: this.model,
			messages: messages.map(toOpenAiMessage),
			stream: true,
			temperature: temperature ?? this.temperature,
		};
		if (maxTokens) body.max_tokens = maxTokens;
		if (tools?.length) {
			body.tools = tools.map((t) => ({ type: 'function', function: t }));
			if (toolChoice) body.tool_choice = toolChoice;
		}
		if (format) {
			body.response_format = typeof format === 'object'
				? { type: 'json_schema', json_schema: { name: 'rag_answer', schema: format } }
				: { type: 'json_object' };
		}

		const timeout = AbortSignal.timeout(this.timeoutMs);
		let response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
		} catch (error) {
			if (signal?.aborted) throw signal.reason ?? error;
			throw new LlmError(`llama-server unreachable (${this.baseUrl})`, { statusCode: 503, cause: error });
		}
		if (!response.ok) {
			const detail = (await response.text().catch(() => '')).slice(0, 300);
			throw new LlmError(`llama-server HTTP ${response.status}: ${detail}`, { statusCode: 502 });
		}

		const decoder = new TextDecoder();
		let buffer = '';
		const toolMap = new Map();

		for await (const chunk of response.body) {
			buffer += decoder.decode(chunk, { stream: true });
			let idx;
			while ((idx = buffer.indexOf('\n')) !== -1) {
				const line = buffer.slice(0, idx).trim();
				buffer = buffer.slice(idx + 1);
				if (!line.startsWith('data: ')) continue;
				const payload = line.slice(6);
				if (payload === '[DONE]') break;
				const event = JSON.parse(payload);
				const delta = event.choices?.[0]?.delta;
				if (delta?.content) yield { type: 'delta', text: delta.content };
				for (const tc of delta?.tool_calls ?? []) {
					const entry = toolMap.get(tc.index) ?? { id: tc.id || `call_${tc.index}`, name: '', args: '' };
					if (tc.id) entry.id = tc.id;
					if (tc.function?.name) entry.name += tc.function.name;
					if (tc.function?.arguments) entry.args += tc.function.arguments;
					toolMap.set(tc.index, entry);
				}
			}
		}

		if (toolMap.size > 0) {
			const calls = [...toolMap.values()].map((tc) => {
				let parsed = {};
				try { parsed = JSON.parse(tc.args || '{}'); } catch {}
				return { id: tc.id, name: tc.name, arguments: parsed };
			});
			yield { type: 'tool_calls', calls };
		}
		yield { type: 'done', stats: {} };
	}
}

function toOpenAiMessage(m) {
	if (m.role === 'tool') return { role: 'tool', tool_call_id: m.id || 'call_0', content: m.content };
	if (m.role === 'assistant' && m.toolCalls?.length) {
		return {
			role: 'assistant',
			content: m.content || null,
			tool_calls: m.toolCalls.map((c, i) => ({
				id: c.id || `call_${i}`,
				type: 'function',
				function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
			})),
		};
	}
	return { role: m.role, content: m.content };
}
