import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import { StorageManager } from '../storage/storage-manager';
import { AiApi } from './ai-api.service';
import { IndexJob } from './ai.models';
import { RagSocket } from './rag-socket.service';

class FakeSocket {
	static instances: FakeSocket[] = [];
	readonly sent: string[] = [];
	private listeners = new Map<string, ((event: unknown) => void)[]>();
	closedWith: number | null = null;
	constructor(readonly url: string) {
		FakeSocket.instances.push(this);
	}
	addEventListener(type: string, listener: (event: unknown) => void): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	send(data: string): void {
		this.sent.push(data);
	}
	close(code?: number): void {
		this.closedWith = code ?? 1000;
	}
	emit(type: string, event: unknown = {}): void {
		(this.listeners.get(type) ?? []).forEach((listener) => listener(event));
	}
	serverSays(payload: unknown): void {
		this.emit('message', { data: JSON.stringify(payload) });
	}
}

const job = (overrides: Partial<IndexJob> = {}): IndexJob => ({
	id: 'job-1',
	kind: 'index',
	state: 'running',
	stage: 'embedding',
	params: {},
	requestedBy: 'admin',
	createdAt: '2026-12-19T10:00:00.000Z',
	startedAt: '2026-12-19T10:00:01.000Z',
	finishedAt: null,
	progress: { processedMessages: 400, totalMessages: 400, processedChunks: 10, totalChunks: 40 },
	error: null,
	result: null,
	...overrides,
});

describe('RagSocket', () => {
	let socket: RagSocket;
	const listJobs = vi.fn();
	const ensureFreshSession = vi.fn(() => of(undefined));
	let token: string | null;

	beforeEach(() => {
		FakeSocket.instances = [];
		token = 'access-1';
		listJobs.mockReset().mockResolvedValue({ jobs: [] });
		ensureFreshSession.mockClear();
		vi.useFakeTimers();
		vi.stubGlobal('WebSocket', FakeSocket);
		TestBed.configureTestingModule({
			providers: [
				{ provide: StorageManager, useValue: { getAccessToken: () => token } },
				{ provide: AuthService, useValue: { ensureFreshSession } },
				{ provide: AiApi, useValue: { listJobs } },
			],
		});
		socket = TestBed.inject(RagSocket);
	});

	afterEach(() => {
		socket.ngOnDestroy();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('authenticates with the token as the first message (never in the URL) and shows live progress by job id', () => {
		socket.acquire();
		const ws = FakeSocket.instances[0];
		expect(ws.url).toMatch(/^wss?:\/\/.+\/ws\/rag$/);
		expect(ws.url).not.toContain('access-1');
		expect(socket.state()).toBe('connecting');

		ws.emit('open');
		expect(JSON.parse(ws.sent[0])).toEqual({ type: 'auth', token: 'access-1' });

		ws.serverSays({
			type: 'ready',
			identity: { username: 'admin', role: 'ADMIN' },
			jobs: [job()],
		});
		expect(socket.state()).toBe('open');
		expect(socket.activeJob()?.id).toBe('job-1');

		ws.serverSays({
			type: 'job.progress',
			job: job({
				progress: {
					processedMessages: 400,
					totalMessages: 400,
					processedChunks: 30,
					totalChunks: 40,
				},
			}),
		});
		expect(socket.activeJob()?.progress.processedChunks).toBe(30);

		ws.serverSays({
			type: 'job.progress',
			job: job({
				state: 'completed',
				stage: 'completed',
				finishedAt: '2026-12-19T10:01:00.000Z',
			}),
		});
		expect(socket.activeJob()).toBeNull();
		expect(socket.latestJob()?.state).toBe('completed');
	});

	it('keeps one socket for several watchers and closes it with the last one', () => {
		socket.acquire();
		socket.acquire();
		expect(FakeSocket.instances).toHaveLength(1);
		socket.release();
		expect(FakeSocket.instances[0].closedWith).toBeNull();
		socket.release();
		expect(FakeSocket.instances[0].closedWith).toBe(1000);
		expect(socket.state()).toBe('idle');
	});

	it('renews an expired token (close code 4401) and reconnects with the new one', async () => {
		socket.acquire();
		FakeSocket.instances[0].emit('open');
		FakeSocket.instances[0].serverSays({ type: 'ready', jobs: [] });

		token = 'access-2';
		FakeSocket.instances[0].emit('close', { code: 4401 });
		await vi.advanceTimersByTimeAsync(0);
		expect(ensureFreshSession).toHaveBeenCalledWith('access-2');
		expect(FakeSocket.instances).toHaveLength(2);
		FakeSocket.instances[1].emit('open');
		expect(JSON.parse(FakeSocket.instances[1].sent[0]).token).toBe('access-2');
	});

	it('falls back to polling the REST endpoint when the socket keeps failing, and returns to the socket when it works', async () => {
		listJobs.mockResolvedValue({ jobs: [job({ id: 'polled' })] });
		socket.acquire();
		for (let attempt = 0; attempt < 3; attempt += 1) {
			FakeSocket.instances.at(-1)!.emit('close', { code: 1006 });
			await vi.advanceTimersByTimeAsync(20_000);
		}
		expect(socket.state()).toBe('polling');
		await vi.advanceTimersByTimeAsync(1600);
		expect(listJobs).toHaveBeenCalled();
		expect(socket.jobs().some((item) => item.id === 'polled')).toBe(true);

		// the socket comes back
		await vi.advanceTimersByTimeAsync(30_000);
		const revived = FakeSocket.instances.at(-1)!;
		revived.emit('open');
		revived.serverSays({ type: 'ready', jobs: [] });
		expect(socket.state()).toBe('open');
		const calls = listJobs.mock.calls.length;
		await vi.advanceTimersByTimeAsync(5000);
		expect(listJobs.mock.calls.length).toBe(calls);
	});

	it('is unavailable without a session', () => {
		token = null;
		socket.acquire();
		expect(socket.state()).toBe('unavailable');
		expect(FakeSocket.instances).toHaveLength(0);
	});
});
