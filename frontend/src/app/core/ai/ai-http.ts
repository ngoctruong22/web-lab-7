import { isPlatformBrowser } from '@angular/common';
import { inject, Injectable, PLATFORM_ID } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import { BROWSER_API_PATH } from '../config/api-base-url';
import { SESSION_EXPIRED_MESSAGE } from '../http/api-error';
import { StorageManager } from '../storage/storage-manager';
import { ChatEvent } from './ai.models';
import { SseParser } from './sse';

/** Failure of a call to the AI service. Unlike ApiError it keeps the server's own message (503: "model is unreachable"). */
export class AiApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = 'AiApiError';
	}
}

const NETWORK_ERROR = 'Не удалось связаться с сервисом. Проверьте соединение.';

/**
 * fetch() with the same token handling as the Angular interceptor: every call carries the access token
 * (the AI service refuses anything without one), and one 401 triggers one shared refresh + one retry.
 * Used instead of HttpClient because the chat is a streamed response and because the interceptor
 * rewrites 502-504 into "backend unreachable", which hides what the AI service actually said.
 */
@Injectable({ providedIn: 'root' })
export class AiHttp {
	private readonly storage = inject(StorageManager);
	private readonly auth = inject(AuthService);
	private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

	async request<T>(
		method: string,
		path: string,
		body?: unknown,
		signal?: AbortSignal,
	): Promise<T> {
		const response = await this.send(method, path, body, 'application/json', signal);
		return (await response.json()) as T;
	}

	/** POST that answers with Server-Sent Events; `onEvent` is called for every parsed event. */
	async stream(
		path: string,
		body: unknown,
		onEvent: (event: ChatEvent) => void,
		signal?: AbortSignal,
	): Promise<void> {
		const response = await this.send('POST', path, body, 'text/event-stream', signal);
		if (!response.body) throw new AiApiError('Сервис вернул пустой ответ.', 502);

		const parser = new SseParser();
		const decoder = new TextDecoder();
		const reader = response.body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				for (const message of parser.push(decoder.decode(value, { stream: true }))) {
					try {
						onEvent({ type: message.event, ...JSON.parse(message.data) } as ChatEvent);
					} catch {
						// a malformed event must not kill the whole answer
					}
				}
			}
		} finally {
			reader.releaseLock();
		}
	}

	private async send(
		method: string,
		path: string,
		body: unknown,
		accept: string,
		signal?: AbortSignal,
	): Promise<Response> {
		if (!this.isBrowser) throw new AiApiError('Недоступно при серверной отрисовке.', 0);
		let token = this.storage.getAccessToken();
		if (!token) throw new AiApiError(SESSION_EXPIRED_MESSAGE, 401);

		const attempt = (accessToken: string): Promise<Response> =>
			fetch(`${BROWSER_API_PATH}${path}`, {
				method,
				signal,
				headers: {
					Authorization: `Bearer ${accessToken}`,
					Accept: accept,
					...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			});

		let response: Response;
		try {
			response = await attempt(token);
			if (response.status === 401) {
				await firstValueFrom(this.auth.ensureFreshSession(token));
				token = this.storage.getAccessToken();
				if (!token) throw new AiApiError(SESSION_EXPIRED_MESSAGE, 401);
				response = await attempt(token);
			}
		} catch (error) {
			if (error instanceof AiApiError) throw error;
			if (signal?.aborted) throw error;
			if (error instanceof Error && error.name === 'ApiError') {
				throw new AiApiError(error.message, 401);
			}
			throw new AiApiError(NETWORK_ERROR, 0);
		}

		if (!response.ok) throw await this.toError(response);
		return response;
	}

	private async toError(response: Response): Promise<AiApiError> {
		let message = `Ошибка сервиса (${response.status})`;
		try {
			const body = (await response.json()) as { error?: unknown; message?: unknown };
			const text = body.error ?? body.message;
			if (typeof text === 'string' && text !== '') message = text;
		} catch {
			// not JSON (a proxy error page): keep the generic text
		}
		if (response.status === 502 || response.status === 504) {
			message = 'Сервис ассистента недоступен. Попробуйте позже.';
		}
		return new AiApiError(message, response.status);
	}
}
