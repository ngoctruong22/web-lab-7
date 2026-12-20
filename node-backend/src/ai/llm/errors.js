export class LlmError extends Error {
	constructor(message, { statusCode = 502, cause } = {}) {
		super(message, { cause });
		this.name = 'LlmError';
		this.statusCode = statusCode;
	}
}
