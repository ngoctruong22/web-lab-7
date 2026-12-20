const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1_024 * 1_024;

export class JavaApiError extends Error {
	constructor(message, { statusCode = 502, details } = {}) {
		super(message);
		this.name = 'JavaApiError';
		this.statusCode = statusCode;
		this.details = details;
	}
}

export class JavaApiClient {
	constructor({
		baseUrl,
		accessToken,
		timeoutMs = DEFAULT_TIMEOUT_MS,
		maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
		fetchImpl = fetch,
	}) {
		const parsedBaseUrl = new URL(baseUrl);
		if (!['http:', 'https:'].includes(parsedBaseUrl.protocol)
			|| parsedBaseUrl.username
			|| parsedBaseUrl.password
			|| parsedBaseUrl.search
			|| parsedBaseUrl.hash) {
			throw new TypeError('Java API base URL must be an HTTP(S) URL without credentials or query parameters');
		}
		if (typeof accessToken !== 'string'
			|| accessToken.length === 0
			|| accessToken.length > 8_192
			|| /\s/.test(accessToken)) {
			throw new TypeError('An access token is required');
		}
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
			throw new TypeError('Java API timeout must be a positive integer');
		}
		if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
			throw new TypeError('Java API response limit must be a positive integer');
		}

		this.baseUrl = parsedBaseUrl;
		this.accessToken = accessToken;
		this.timeoutMs = timeoutMs;
		this.maxResponseBytes = maxResponseBytes;
		this.fetchImpl = fetchImpl;
	}

	async getIdentity({ signal } = {}) {
		const identity = await this.request('/api/auth/identity', { signal });
		if (identity.role !== 'ADMIN' && identity.role !== 'USER') {
			throw new JavaApiError('Java API returned an unsupported identity role', { statusCode: 502 });
		}
		if (typeof identity.username !== 'string' || identity.username.length === 0) {
			throw new JavaApiError('Java API returned an invalid identity', { statusCode: 502 });
		}
		return identity;
	}

	async requireAdmin({ signal } = {}) {
		const identity = await this.getIdentity({ signal });
		if (identity.role !== 'ADMIN') {
			throw new JavaApiError('Administrator access is required', {
				statusCode: 403,
				details: identity,
			});
		}
		return identity;
	}

	createStudent(student, { signal } = {}) {
		return this.request('/api/students', { method: 'POST', body: student, signal });
	}

	searchStudents({ page, size, signal }) {
		const query = new URLSearchParams({
			page: String(page),
			size: String(size),
			sortBy: 'isuId',
			sortDirection: 'asc',
		});
		return this.request(`/api/students?${query}`, { signal });
	}

	/** Read-only student query with the filters of GET /api/students (Lab 7 assistant tools). */
	listStudents({ page = 0, size = 20, search, fullName, groupName, dormitoryNumber, foreigner, sortBy = 'isuId', sortDirection = 'asc', signal } = {}) {
		const query = new URLSearchParams({ page: String(page), size: String(size), sortBy, sortDirection });
		const filters = { search, fullName, groupName, dormitoryNumber, foreigner };
		for (const [name, value] of Object.entries(filters)) {
			if (value !== undefined && value !== null && value !== '') query.set(name, String(value));
		}
		return this.request(`/api/students?${query}`, { signal });
	}

	getStudent(isuId, { signal } = {}) {
		if (!/^[1-9]\d{0,18}$/.test(String(isuId))) throw new TypeError('isuId must be a positive integer');
		return this.request(`/api/students/${isuId}`, { signal });
	}

	getAuditRevision({ signal } = {}) {
		return this.request('/api/audit/revision', { signal });
	}

	async request(path, { method = 'GET', body, signal } = {}) {
		signal?.throwIfAborted();
		const target = new URL(path, this.baseUrl);
		if (target.origin !== this.baseUrl.origin) {
			throw new TypeError('Java API request path must remain on the configured origin');
		}
		const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
		const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		const headers = {
			Accept: 'application/json',
			Authorization: `Bearer ${this.accessToken}`,
		};
		const request = {
			method,
			headers,
			redirect: 'manual',
			signal: requestSignal,
		};
		if (body !== undefined) {
			headers['Content-Type'] = 'application/json';
			request.body = JSON.stringify(body);
		}

		let response;
		try {
			response = await this.fetchImpl(target, request);
		} catch (error) {
			if (signal?.aborted) throw signal.reason ?? error;
			if (timeoutSignal.aborted) {
				throw new JavaApiError('Java API request timed out', { statusCode: 504 });
			}
			throw new JavaApiError('Java API request failed', { statusCode: 502 });
		}

		let payload;
		try {
			payload = await readResponse(response, this.maxResponseBytes);
		} catch (error) {
			if (signal?.aborted) throw signal.reason ?? error;
			if (timeoutSignal.aborted) {
				throw new JavaApiError('Java API response timed out', { statusCode: 504 });
			}
			throw error;
		}
		if (!response.ok) {
			const message = typeof payload?.message === 'string'
				? payload.message
				: `Java API returned HTTP ${response.status}`;
			throw new JavaApiError(message, { statusCode: response.status, details: payload });
		}
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
			throw new JavaApiError('Java API returned invalid JSON', { statusCode: 502 });
		}
		return payload;
	}
}

async function readResponse(response, maxBytes) {
	const contentLength = response.headers.get('content-length');
	if (contentLength !== null) {
		const parsedLength = Number(contentLength);
		if (!Number.isSafeInteger(parsedLength) || parsedLength < 0) {
			await response.body?.cancel();
			throw new JavaApiError('Java API returned an invalid Content-Length', { statusCode: 502 });
		}
		if (parsedLength > maxBytes) {
			await response.body?.cancel();
			throw new JavaApiError('Java API response exceeds the allowed size', { statusCode: 502 });
		}
	}
	if (!response.body) {
		throw new JavaApiError('Java API returned an empty response', { statusCode: 502 });
	}

	const reader = response.body.getReader();
	const chunks = [];
	let bytesRead = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytesRead += value.byteLength;
			if (bytesRead > maxBytes) {
				await reader.cancel();
				throw new JavaApiError('Java API response exceeds the allowed size', { statusCode: 502 });
			}
			chunks.push(Buffer.from(value));
		}
	} finally {
		reader.releaseLock();
	}

	const text = Buffer.concat(chunks).toString('utf8');
	if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
		if (response.ok) {
			throw new JavaApiError('Java API returned a non-JSON response', { statusCode: 502 });
		}
		return text.length === 0 ? undefined : { message: text.slice(0, 1_000) };
	}
	try {
		const losslessIsuIds = text.replace(/("isuId"\s*:\s*)(-?\d+)(?=\s*[,}])/g, '$1"$2"');
		return JSON.parse(losslessIsuIds);
	} catch {
		throw new JavaApiError('Java API returned invalid JSON', { statusCode: 502 });
	}
}
