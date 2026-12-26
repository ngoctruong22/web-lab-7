import { WebSocketServer } from 'ws';

const OPEN = 1;
const MAX_BUFFERED_BYTES = 1_000_000;

/**
 * WebSocket channel for indexing progress (path /ws/rag).
 *
 * Browsers cannot set headers on a WebSocket, and putting the token in the URL would leak it into logs,
 * so the protocol is: connect, then the FIRST message must be {"type":"auth","token":"<access token>"}
 * within 5 s. The token is checked by the Java backend like on every other endpoint. After that:
 *
 *   server -> client  ready {identity, jobs}            once, right after auth
 *                     job.progress {job}                 every job change (stage, processed chunks, result, error)
 *                     pong / error {code, message}
 *   client -> server  auth {token}                       again after a token refresh (same user only)
 *                     subscribe {jobId} / unsubscribe     optional filter; by default every job is delivered
 *                     jobs                                resend the recent jobs
 *                     ping
 *
 * The identity is re-verified periodically; a revoked/expired token closes the socket with code 4401.
 */
export class RealtimeHub {
	constructor({ queue, verifier, path = '/ws/rag', authTimeoutMs = 5_000, revalidateMs = 60_000, pingMs = 25_000, maxConnections = 200 }) {
		this.queue = queue;
		this.verifier = verifier;
		this.path = path;
		this.authTimeoutMs = authTimeoutMs;
		this.revalidateMs = revalidateMs;
		this.pingMs = pingMs;
		this.maxConnections = maxConnections;
		this.sockets = new Set();
		this.wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1_024 });
		this.onUpdate = (job) => this.#broadcast(job);
		this.queue.on('update', this.onUpdate);
		this.timers = new Set();
	}

	attach(server) {
		server.on('upgrade', (request, socket, head) => {
			let pathname;
			try {
				pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
			} catch {
				socket.destroy();
				return;
			}
			if (pathname !== this.path) return; // another hub may own this path; attachAll() answers 404 if nobody does
			request.upgradeHandled = true;
			if (this.sockets.size >= this.maxConnections) {
				socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
				socket.destroy();
				return;
			}
			this.wss.handleUpgrade(request, socket, head, (ws) => this.#onConnection(ws));
		});
	}

	#onConnection(ws) {
		const state = { ws, token: null, identity: null, subscriptions: new Set(), alive: true, busy: Promise.resolve() };
		this.sockets.add(state);

		const authTimer = setTimeout(() => {
			if (!state.identity) this.#close(state, 4401, 'Authentication timeout');
		}, this.authTimeoutMs);
		const revalidate = setInterval(async () => {
			if (!state.token) return;
			try {
				await this.verifier.verify(state.token, { fresh: true });
			} catch (error) {
				if (error.statusCode === 503) return; // Java is down: do not drop everybody
				this.#send(state, { type: 'error', code: 'unauthorized', message: 'Access token is no longer valid' });
				this.#close(state, 4401, 'Unauthorized');
			}
		}, this.revalidateMs);
		const ping = setInterval(() => {
			if (!state.alive) {
				ws.terminate();
				return;
			}
			state.alive = false;
			ws.ping();
		}, this.pingMs);
		for (const timer of [authTimer, revalidate, ping]) {
			timer.unref?.();
			this.timers.add(timer);
		}

		ws.on('pong', () => {
			state.alive = true;
		});
		ws.on('message', (data) => {
			// handled one at a time, so an auth in flight is finished before the next message is looked at
			state.busy = state.busy.then(() => this.#onMessage(state, data)).catch(() => {});
		});
		ws.on('close', () => {
			this.sockets.delete(state);
			for (const timer of [authTimer, revalidate, ping]) {
				clearTimeout(timer);
				clearInterval(timer);
				this.timers.delete(timer);
			}
		});
		ws.on('error', () => ws.terminate());
	}

	async #onMessage(state, data) {
		let message;
		try {
			message = JSON.parse(data.toString('utf8'));
		} catch {
			this.#send(state, { type: 'error', code: 'bad_message', message: 'Messages must be JSON' });
			return;
		}
		if (typeof message !== 'object' || message === null || typeof message.type !== 'string') return;

		if (message.type === 'auth') {
			try {
				const identity = await this.verifier.verify(typeof message.token === 'string' ? message.token : '', { fresh: true });
				if (state.identity && state.identity.username !== identity.username) {
					this.#close(state, 4403, 'Identity changed');
					return;
				}
				const first = !state.identity;
				state.token = message.token;
				state.identity = identity;
				if (first) this.#send(state, { type: 'ready', identity, jobs: this.queue.list(5) });
			} catch (error) {
				this.#send(state, { type: 'error', code: 'unauthorized', message: error.message });
				this.#close(state, 4401, 'Unauthorized');
			}
			return;
		}

		if (!state.identity) {
			this.#send(state, { type: 'error', code: 'unauthorized', message: 'Send {"type":"auth","token":...} first' });
			this.#close(state, 4401, 'Unauthorized');
			return;
		}
		switch (message.type) {
			case 'ping': this.#send(state, { type: 'pong' }); break;
			case 'jobs': this.#send(state, { type: 'jobs', jobs: this.queue.list(10) }); break;
			case 'subscribe': if (typeof message.jobId === 'string') state.subscriptions.add(message.jobId); break;
			case 'unsubscribe': if (typeof message.jobId === 'string') state.subscriptions.delete(message.jobId); break;
			default: this.#send(state, { type: 'error', code: 'unknown_type', message: `Unknown message type "${message.type.slice(0, 20)}"` });
		}
	}

	#send(state, payload) {
		if (state.ws.readyState !== OPEN || state.ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
		state.ws.send(JSON.stringify(payload));
	}

	#close(state, code, reason) {
		if (state.ws.readyState === OPEN) state.ws.close(code, reason);
	}

	#broadcast(job) {
		for (const state of this.sockets) {
			if (!state.identity) continue;
			if (state.subscriptions.size > 0 && !state.subscriptions.has(job.id)) continue;
			this.#send(state, { type: 'job.progress', job });
		}
	}

	connectionCount() {
		return this.sockets.size;
	}

	async close() {
		this.queue.off('update', this.onUpdate);
		for (const timer of this.timers) {
			clearTimeout(timer);
			clearInterval(timer);
		}
		for (const state of this.sockets) state.ws.terminate();
		this.sockets.clear();
		await new Promise((resolve) => this.wss.close(resolve));
	}
}
