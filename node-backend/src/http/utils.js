const MAX_ACCESS_TOKEN_BYTES = 8 * 1_024;
const DEFAULT_MAX_REQUEST_BODY_BYTES = 32 * 1_024;

export function sendJson(response, statusCode, body, { allow, closeConnection = false } = {}) {
	const payload = Buffer.from(JSON.stringify(body));
	response.statusCode = statusCode;
	response.setHeader('Content-Type', 'application/json; charset=utf-8');
	response.setHeader('Content-Length', payload.byteLength);
	response.setHeader('Cache-Control', 'no-store');
	response.setHeader('X-Content-Type-Options', 'nosniff');
	if (allow) response.setHeader('Allow', allow);
	if (closeConnection) response.setHeader('Connection', 'close');
	response.end(payload);
}

export function readBearerToken(request) {
	const authorization = request.headers.authorization;
	if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return undefined;
	const token = authorization.slice(7);
	if (token.length === 0 || Buffer.byteLength(token, 'utf8') > MAX_ACCESS_TOKEN_BYTES || /\s/.test(token)) {
		return undefined;
	}
	return token;
}

export async function readJsonBody(request, maximumBytes = DEFAULT_MAX_REQUEST_BODY_BYTES) {
	const contentLengthHeader = request.headers['content-length'];
	if (contentLengthHeader !== undefined) {
		const contentLength = Number(contentLengthHeader);
		if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
			throw Object.assign(new Error('Invalid Content-Length'), { statusCode: 400 });
		}
		if (contentLength > maximumBytes) {
			throw Object.assign(new Error('Request body exceeds the allowed size'), { statusCode: 413 });
		}
	}

	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.byteLength;
		if (size > maximumBytes) {
			throw Object.assign(new Error('Request body exceeds the allowed size'), { statusCode: 413 });
		}
		chunks.push(chunk);
	}

	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		throw Object.assign(new Error('Request body must contain valid JSON'), { statusCode: 400 });
	}
}
