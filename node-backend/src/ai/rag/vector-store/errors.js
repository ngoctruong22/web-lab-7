export class VectorStoreError extends Error {
	constructor(message, { code = 'store_error', statusCode = 502, existing, cause } = {}) {
		super(message, { cause });
		this.name = 'VectorStoreError';
		this.code = code;
		this.statusCode = statusCode;
		this.existing = existing;
	}
}
