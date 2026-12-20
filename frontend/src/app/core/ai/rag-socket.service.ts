import { isPlatformBrowser } from '@angular/common';
import { computed, inject, Injectable, OnDestroy, PLATFORM_ID, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import { StorageManager } from '../storage/storage-manager';
import { AiApi } from './ai-api.service';
import { IndexJob } from './ai.models';

export type SocketState =
	| 'idle'
	| 'connecting'
	| 'open'
	| 'reconnecting'
	/** the WebSocket cannot be used (blocked by a proxy...): progress comes from polling the REST endpoint */
	| 'polling'
	| 'unavailable';

const WS_PATH = '/ws/rag';
const POLL_INTERVAL_MS = 1500;
const MAX_BACKOFF_MS = 15_000;
const FAILURES_BEFORE_POLLING = 3;
const AUTH_FAILED_CLOSE_CODE = 4401;

/**
 * Live indexing progress. The server pushes {job id, stage, processed chunks...} over a WebSocket
 * (`/ws/rag`); the first message the client sends is its access token. If the socket cannot be used the
 * service silently falls back to polling GET /api/rag/jobs so the progress bar still moves.
 *
 * Components call acquire() when they need live data and release() when they are done; the socket
 * exists only while somebody is watching.
 */
@Injectable({ providedIn: 'root' })
export class RagSocket implements OnDestroy {
	private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
	private readonly storage = inject(StorageManager);
	private readonly auth = inject(AuthService);
	private readonly api = inject(AiApi);

	readonly state = signal<SocketState>('idle');
	private readonly byId = signal<Record<string, IndexJob>>({});
	readonly jobs = computed(() =>
		Object.values(this.byId()).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),
	);
	/** The job that is queued or running right now, if any. */
	readonly activeJob = computed(
		() => this.jobs().find((job) => job.state === 'queued' || job.state === 'running') ?? null,
	);
	readonly latestJob = computed(() => this.jobs()[0] ?? null);

	private users = 0;
	private socket: WebSocket | null = null;
	private failures = 0;
	private everOpened = false;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private lastAuthRetry = 0;

	acquire(): void {
		if (!this.isBrowser) return;
		this.users += 1;
		if (this.users === 1) this.connect();
	}

	release(): void {
		if (!this.isBrowser || this.users === 0) return;
		this.users -= 1;
		if (this.users === 0) this.disconnect();
	}

	/** Merges a job snapshot obtained over REST (the status call, the response of "start indexing"). */
	track(job: IndexJob | null | undefined): void {
		if (!job) return;
		this.byId.update((current) => ({ ...current, [job.id]: job }));
	}

	ngOnDestroy(): void {
		this.disconnect();
	}

	private connect(): void {
		const token = this.storage.getAccessToken();
		if (!token) {
			this.state.set('unavailable');
			return;
		}
		this.state.set(this.everOpened ? 'reconnecting' : 'connecting');

		let socket: WebSocket;
		try {
			const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
			socket = new WebSocket(`${scheme}://${location.host}${WS_PATH}`);
		} catch {
			this.onFailure();
			return;
		}
		this.socket = socket;

		socket.addEventListener('open', () => {
			// the token travels in the first message, not in the URL (URLs end up in logs)
			socket.send(
				JSON.stringify({ type: 'auth', token: this.storage.getAccessToken() ?? token }),
			);
		});
		socket.addEventListener('message', (event) => this.onMessage(event.data));
		socket.addEventListener('close', (event) => {
			if (this.socket !== socket) return; // an old socket we already replaced
			this.socket = null;
			void this.onClose(event.code);
		});
		socket.addEventListener('error', () => {
			// 'close' always follows; nothing to do here
		});
	}

	private onMessage(raw: unknown): void {
		let message: { type?: string; jobs?: IndexJob[]; job?: IndexJob };
		try {
			message = JSON.parse(String(raw));
		} catch {
			return;
		}
		switch (message.type) {
			case 'ready':
				this.failures = 0;
				this.everOpened = true;
				this.state.set('open');
				this.stopPolling();
				(message.jobs ?? []).forEach((job) => this.track(job));
				break;
			case 'jobs':
				(message.jobs ?? []).forEach((job) => this.track(job));
				break;
			case 'job.progress':
				this.track(message.job);
				break;
			default:
		}
	}

	private async onClose(code: number): Promise<void> {
		if (this.users === 0) return;

		if (code === AUTH_FAILED_CLOSE_CODE) {
			// the access token expired while connected: renew it once (shared with the HTTP interceptor)
			const now = Date.now();
			if (now - this.lastAuthRetry > 10_000) {
				this.lastAuthRetry = now;
				const used = this.storage.getAccessToken();
				try {
					if (used) await firstValueFrom(this.auth.ensureFreshSession(used));
					if (this.users > 0) this.connect();
					return;
				} catch {
					this.state.set('unavailable');
					return;
				}
			}
		}
		this.onFailure();
	}

	private onFailure(): void {
		this.failures += 1;
		if (this.failures >= FAILURES_BEFORE_POLLING) this.startPolling();
		else this.state.set(this.everOpened ? 'reconnecting' : 'connecting');

		const delay = Math.min(1000 * 2 ** (this.failures - 1), MAX_BACKOFF_MS);
		// keep trying to get the socket back, slowly, even while polling
		this.reconnectTimer = setTimeout(
			() => {
				this.reconnectTimer = null;
				if (this.users > 0) this.connect();
			},
			this.state() === 'polling' ? 30_000 : delay,
		);
	}

	private startPolling(): void {
		this.state.set('polling');
		if (this.pollTimer !== null) return;
		const poll = (): void => {
			this.api
				.listJobs()
				.then(({ jobs }) => jobs.forEach((job) => this.track(job)))
				.catch(() => undefined);
		};
		poll();
		this.pollTimer = setInterval(poll, POLL_INTERVAL_MS);
	}

	private stopPolling(): void {
		if (this.pollTimer !== null) clearInterval(this.pollTimer);
		this.pollTimer = null;
	}

	private disconnect(): void {
		this.stopPolling();
		if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
		const socket = this.socket;
		this.socket = null;
		socket?.close(1000);
		this.state.set('idle');
		this.failures = 0;
	}
}
