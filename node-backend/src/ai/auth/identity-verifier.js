import { createHash } from 'node:crypto';
import { JavaApiClient, JavaApiError } from '../../csv/java-api-client.js';

/**
 * The single gate of the Lab 7 module. Every request to RAG, the assistant, the playground and the
 * WebSocket must carry the user's access token; this class asks the Java backend (the only authority,
 * Node.js never decodes a JWT or sees the signing secret) who the token belongs to.
 *
 * The verified token is then the ONLY credential used for everything done on behalf of that request,
 * including the student tools the LLM may call. There is no service-to-service shortcut: the internal
 * Java->Node audit token is not an access token and is rejected by Java here.
 */
export class AuthError extends Error {
	constructor(message, statusCode = 401) {
		super(message);
		this.name = 'AuthError';
		this.statusCode = statusCode;
	}
}

export class IdentityVerifier {
	constructor({ javaApiUrl, timeoutMs = 10_000, cacheTtlMs = 10_000, maxEntries = 500, fetchImpl = fetch, now = Date.now }) {
		this.javaApiUrl = javaApiUrl;
		this.timeoutMs = timeoutMs;
		this.cacheTtlMs = cacheTtlMs;
		this.maxEntries = maxEntries;
		this.fetchImpl = fetchImpl;
		this.now = now;
		this.cache = new Map();
	}

	/** Creates the Java client bound to one verified token (used by the student tools). */
	javaClientFor(accessToken) {
		return new JavaApiClient({
			baseUrl: this.javaApiUrl,
			accessToken,
			timeoutMs: this.timeoutMs,
			fetchImpl: this.fetchImpl,
		});
	}

	/**
	 * @returns {Promise<{username: string, role: 'ADMIN'|'USER'}>}
	 * @throws {AuthError} 401 when the token is missing/invalid/expired, 503 when Java is unreachable
	 */
	async verify(accessToken, { signal, fresh = false } = {}) {
		if (typeof accessToken !== 'string' || accessToken.length === 0) {
			throw new AuthError('Bearer access token is required');
		}
		const key = createHash('sha256').update(accessToken).digest('hex');
		const cached = this.cache.get(key);
		if (!fresh && cached && cached.expiresAt > this.now()) return cached.identity;

		let identity;
		try {
			identity = await this.javaClientFor(accessToken).getIdentity({ signal });
		} catch (error) {
			this.cache.delete(key);
			if (error instanceof JavaApiError) {
				if (error.statusCode === 401 || error.statusCode === 403) {
					throw new AuthError('Access token is invalid or expired', 401);
				}
				throw new AuthError('Authentication service is unavailable', 503);
			}
			if (error instanceof TypeError) throw new AuthError('Bearer access token is invalid', 401);
			throw error;
		}

		if (this.cache.size >= this.maxEntries) this.cache.delete(this.cache.keys().next().value);
		const safeIdentity = Object.freeze({ username: identity.username, role: identity.role });
		this.cache.set(key, { identity: safeIdentity, expiresAt: this.now() + this.cacheTtlMs });
		return safeIdentity;
	}

	requireAdmin(identity) {
		if (identity.role !== 'ADMIN') throw new AuthError('Administrator access is required', 403);
	}
}
