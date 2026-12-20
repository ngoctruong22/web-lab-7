import { createHash } from 'node:crypto';

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u00AD]/g;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** NFC, no invisible characters, no NBSP, collapsed blank space, decorative separator runs shortened. */
export function normalizeText(value) {
	if (typeof value !== 'string') return '';
	return value
		.normalize('NFC')
		.replace(INVISIBLE, '')
		.replace(CONTROL, '')
		.replace(/[\u00A0\u2007\u202F]/g, ' ')
		.replace(/\r\n?/g, '\n')
		.replace(/[ \t]+/g, ' ')
		.replace(/ *\n */g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.replace(/([-=_*~•·▬━─]){4,}/g, '$1$1$1')
		.replace(/([!?.,])\1{3,}/g, '$1$1$1')
		.trim();
}

/** Letters and digits only, lower-case. A message is "noise" when almost nothing is left. */
export function significantCharacters(value) {
	return (value.match(/[\p{L}\p{N}]/gu) ?? []).length;
}

/** Key for exact-duplicate detection: case, spacing and punctuation are ignored. */
export function duplicateKey(value) {
	return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

export function sha1(value) {
	return createHash('sha1').update(value).digest('hex');
}

/** Deterministic UUID-shaped id from any string (Qdrant accepts only uint or UUID point ids). */
export function uuidFromString(value) {
	const hex = sha1(value).slice(0, 32).split('');
	hex[12] = '5';
	hex[16] = '89ab'[Number.parseInt(hex[16], 16) % 4];
	const text = hex.join('');
	return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20, 32)}`;
}

/** Collapses whitespace for substring comparisons of quotes. */
export function squashWhitespace(value) {
	return value.replace(/\s+/g, ' ').trim();
}
