import { readBearerToken, readJsonBody, sendJson } from '../http/utils.js';
import { AuthError } from './auth/identity-verifier.js';

const MAX_BODY_BYTES = 16 * 1_024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROUTE_PREFIX = /^\/api\/(?:rag|assistant|playground)(?:\/|$)/;

function statusOf(error) {
	if (Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 600) return error.statusCode;
	if (error.code === 'dimension_mismatch') return 409;
	if (error instanceof TypeError) return 400;
	return 500;
}

function publicMessage(error, status) {
	if (status >= 500 && !error.statusCode) return 'Internal error';
	if (error.code === 'dimension_mismatch') return 'The index was built with a different embedding model. An administrator has to rebuild it.';
	return error.message;
}

function requireJson(request) {
	if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
		throw Object.assign(new Error('Content-Type must be application/json'), { statusCode: 415 });
	}
}

/** The browser reports how the screen looks now. Only known keys with plausible values pass: it ends up in a prompt. */
export function sanitizeUiState(value) {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const state = {};
	if (['light', 'dark', 'system'].includes(value.mode)) state.mode = value.mode;
	if (Number.isFinite(value.fontScale)) state.fontScale = Math.min(160, Math.max(70, Math.round(value.fontScale)));
	for (const key of ['background', 'header', 'accent']) {
		if (value[key] === null) state[key] = null;
		else if (typeof value[key] === 'string' && /^[#a-zA-Z0-9(),.%\s/-]{1,40}$/.test(value[key])) state[key] = value[key];
	}
	if (typeof value.chatOpen === 'boolean') state.chatOpen = value.chatOpen;
	if (Number.isFinite(value.chatWidth)) state.chatWidth = Math.min(900, Math.max(0, Math.round(value.chatWidth)));
	if (typeof value.path === 'string' && /^\/[a-z0-9/_-]{0,40}$/i.test(value.path)) state.path = value.path;
	return Object.keys(state).length > 0 ? state : null;
}

class SseWriter {
	constructor(response) {
		response.statusCode = 200;
		response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
		response.setHeader('Cache-Control', 'no-cache, no-transform');
		response.setHeader('X-Accel-Buffering', 'no');
		response.setHeader('X-Content-Type-Options', 'nosniff');
		response.flushHeaders();
		this.response = response;
		this.keepAlive = setInterval(() => response.write(': keep-alive\n\n'), 15_000);
		this.keepAlive.unref?.();
	}

	send(event, data) {
		if (!this.response.writableEnded) this.response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	}

	end() {
		clearInterval(this.keepAlive);
		if (!this.response.writableEnded) this.response.end();
	}
}

/**
 * HTTP surface of the Lab 7 module. Every route first resolves the caller from the Bearer access token
 * through the Java backend; no token, an invalid token or the internal service token all end in 401. What
 * is done afterwards (including the student queries the LLM runs) is done with THAT token only.
 */
export function createAiRoutes({ verifier, rag, queue, assistant, playground, history, provider, limiter, llm }) {
	let datasetCache = null;
	let healthCache = null;

	async function dataset() {
		if (datasetCache && datasetCache.expires > Date.now()) return datasetCache.value;
		let value;
		try {
			const info = await provider.describe();
			value = { ok: true, ...info };
		} catch (error) {
			value = { ok: false, error: error.message };
		}
		datasetCache = { value, expires: Date.now() + 30_000 };
		return value;
	}

	async function llmHealth() {
		if (healthCache && healthCache.expires > Date.now()) return healthCache.value;
		const value = { model: llm.name, ...(await llm.health().catch((error) => ({ ok: false, detail: error.message }))) };
		delete value.installed;
		healthCache = { value, expires: Date.now() + 10_000 };
		return value;
	}

	async function route(request, response, pathname, identity, signal) {
		const method = request.method ?? 'GET';
		const query = new URL(request.url ?? '/', 'http://localhost').searchParams;
		const send = (status, body) => sendJson(response, status, body);
		const notAllowed = (allow) => sendJson(response, 405, { error: 'Method Not Allowed' }, { allow });

		// ---------------------------------------------------------------- RAG
		if (pathname === '/api/rag/status') {
			if (method !== 'GET') return notAllowed('GET');
			const [index, data, health] = await Promise.all([rag.describeIndex(), dataset(), llmHealth()]);
			return send(200, { index, dataset: data, llm: health, latestJob: queue.latest(), isAdmin: identity.role === 'ADMIN' });
		}
		if (pathname === '/api/rag/index') {
			if (method !== 'POST') return notAllowed('POST');
			verifier.requireAdmin(identity);
			requireJson(request);
			const body = await readJsonBody(request, MAX_BODY_BYTES);
			const mode = body?.mode === 'rebuild' ? 'rebuild' : 'incremental';
			const limit = Number.isInteger(body?.limit) && body.limit > 0 ? Math.min(body.limit, 1_000_000) : undefined;
			const job = queue.enqueue({ mode, ...(limit ? { limit } : {}) }, { requestedBy: identity.username });
			return send(202, { jobId: job.id, job });
		}
		if (pathname === '/api/rag/jobs') {
			if (method !== 'GET') return notAllowed('GET');
			return send(200, { jobs: queue.list(20) });
		}
		const jobMatch = pathname.match(/^\/api\/rag\/jobs\/([0-9a-f-]{36})(\/cancel)?$/i);
		if (jobMatch && UUID.test(jobMatch[1])) {
			if (jobMatch[2]) {
				if (method !== 'POST') return notAllowed('POST');
				verifier.requireAdmin(identity);
				const job = queue.cancel(jobMatch[1]);
				return job ? send(200, { job }) : send(404, { error: 'Job not found or already finished' });
			}
			if (method !== 'GET') return notAllowed('GET');
			const job = queue.get(jobMatch[1]);
			return job ? send(200, { job }) : send(404, { error: 'Job not found' });
		}
		if (pathname === '/api/rag/ask') {
			if (method !== 'POST') return notAllowed('POST');
			requireJson(request);
			const body = await readJsonBody(request, MAX_BODY_BYTES);
			const release = limiter.acquire(identity.username);
			try {
				const topK = Number.isInteger(body?.topK) ? Math.min(Math.max(body.topK, 1), 12) : undefined;
				return send(200, await rag.ask(body?.question, { topK, signal }));
			} finally {
				release();
			}
		}
		const messageMatch = pathname.match(/^\/api\/rag\/messages\/([A-Za-z0-9_-]{1,40})$/);
		if (messageMatch) {
			if (method !== 'GET') return notAllowed('GET');
			const message = await rag.getOriginalMessage(messageMatch[1]);
			return message ? send(200, { message }) : send(404, { error: 'Message not found in the source data' });
		}

		// ---------------------------------------------------------------- assistant
		if (pathname === '/api/assistant/commands') {
			if (method !== 'GET') return notAllowed('GET');
			return send(200, { agent: assistant.settings.agentName, commands: assistant.listCommands() });
		}
		if (pathname === '/api/assistant/tools') {
			if (method !== 'GET') return notAllowed('GET');
			return send(200, { tools: assistant.listTools() });
		}
		if (pathname === '/api/assistant/conversations') {
			if (method === 'GET') return send(200, { conversations: await history.list(identity.username) });
			if (method === 'POST') return send(201, { conversation: await history.create(identity.username) });
			return notAllowed('GET, POST');
		}
		const conversationMatch = pathname.match(/^\/api\/assistant\/conversations\/([0-9a-f-]{36})$/i);
		if (conversationMatch) {
			const id = conversationMatch[1];
			if (method === 'GET') {
				const conversation = await history.get(identity.username, id);
				return conversation ? send(200, { conversation }) : send(404, { error: 'Conversation not found' });
			}
			if (method === 'DELETE') {
				return (await history.remove(identity.username, id)) ? send(200, { status: 'deleted' }) : send(404, { error: 'Conversation not found' });
			}
			return notAllowed('GET, DELETE');
		}
		if (pathname === '/api/assistant/chat') {
			if (method !== 'POST') return notAllowed('POST');
			requireJson(request);
			const body = await readJsonBody(request, MAX_BODY_BYTES);
			const release = limiter.acquire(identity.username);
			const events = assistant.handle({
				identity,
				java: verifier.javaClientFor(request.verifiedToken),
				message: body?.message,
				viewportHint: typeof body?.viewportHint === 'string' ? body.viewportHint.slice(0, 120) : '',
				uiState: sanitizeUiState(body?.uiState),
				conversationId: typeof body?.conversationId === 'string' && UUID.test(body.conversationId) ? body.conversationId : undefined,
				signal,
			});
			try {
				if (/text\/event-stream/i.test(request.headers.accept ?? '')) {
					const first = await events.next(); // errors before any output still become a normal HTTP error
					const sse = new SseWriter(response);
					try {
						if (!first.done) sse.send(first.value.type, first.value);
						for await (const event of events) sse.send(event.type, event);
					} catch (error) {
						if (!signal.aborted) {
							const status = statusOf(error);
							if (status >= 500 && !error.statusCode) console.error(`Assistant stream failed: ${error.message}`);
							sse.send('error', { message: publicMessage(error, status), statusCode: status });
						}
					} finally {
						sse.end();
					}
					return undefined;
				}
				const collected = { text: '', sources: [], playground: null, job: null, conversationId: null, saved: false, tools: [] };
				for await (const event of events) {
					if (event.type === 'delta') collected.text += event.text;
					else if (event.type === 'retract') collected.text = '';
					else if (event.type === 'sources') collected.sources = event.items;
					else if (event.type === 'playground') collected.playground = event;
					else if (event.type === 'job') collected.job = event.jobId;
					else if (event.type === 'tool.end') collected.tools.push({ name: event.name, ok: event.ok, summary: event.summary });
					else if (event.type === 'done') Object.assign(collected, { conversationId: event.conversationId, saved: event.saved, title: event.title });
					else if (event.type === 'meta') collected.command = event.command;
				}
				return send(200, collected);
			} finally {
				release();
			}
		}

		// ---------------------------------------------------------------- playground
		if (pathname === '/api/playground/info') {
			if (method !== 'GET') return notAllowed('GET');
			return send(200, playground.info());
		}
		if (pathname === '/api/playground/generate') {
			if (method !== 'POST') return notAllowed('POST');
			requireJson(request);
			const body = await readJsonBody(request, MAX_BODY_BYTES);
			const release = limiter.acquire(identity.username);
			try {
				return send(200, await playground.generate(body?.prompt, { signal }));
			} finally {
				release();
			}
		}
		return send(404, { error: 'Not Found' });
	}

	return {
		matches: (pathname) => ROUTE_PREFIX.test(pathname),

		async handle(request, response, pathname) {
			const controller = new AbortController();
			response.on('close', () => {
				if (!response.writableFinished) controller.abort(new DOMException('Client disconnected', 'AbortError'));
			});
			try {
				const token = readBearerToken(request);
				if (!token) throw new AuthError('Bearer access token is required');
				const identity = await verifier.verify(token, { signal: controller.signal });
				request.verifiedToken = token;
				await route(request, response, pathname, identity, controller.signal);
			} catch (error) {
				if (controller.signal.aborted || response.writableEnded) return;
				const status = statusOf(error);
				if (status >= 500 && !error.statusCode) console.error(`AI request failed (${pathname}): ${error.stack ?? error.message}`);
				if (response.headersSent) {
					response.end();
					return;
				}
				sendJson(response, status, { error: publicMessage(error, status) }, { closeConnection: status === 401 || status === 413 });
			}
		},
	};
}
