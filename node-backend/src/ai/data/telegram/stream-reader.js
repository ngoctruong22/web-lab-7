import { createReadStream } from 'node:fs';

/**
 * Streaming reader for Telegram Desktop's single-chat export (result.json):
 *
 *   { "name": "...", "type": "...", "id": 123, "messages": [ {...}, {...}, ... ] }
 *
 * The file of a busy chat is hundreds of megabytes. JSON.parse of the whole document needs several times
 * that much memory, so this reader walks the text once and hands out the elements of the top-level
 * `messages` array one by one; only one message is ever parsed at a time. It is a tiny JSON scanner (string
 * and escape aware, counts nesting), not a general parser: each extracted element is parsed with JSON.parse.
 *
 * Yields:
 *   { kind: 'header',  header }     once, first: the fields that precede "messages" (name, type, id)
 *   { kind: 'message', raw }        every message object
 *   { kind: 'invalid', reason }     an element that is not valid JSON (the scan goes on after it)
 *
 * Throws ExportShapeError when there is no top-level "messages" array near the start of the file
 * (a whole-account export keeps chats under chats.list: the provider handles that shape separately).
 */
export class ExportShapeError extends Error {
	constructor(message) {
		super(message);
		this.name = 'ExportShapeError';
	}
}

const MAX_HEADER_CHARS = 1_048_576;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const COLON = 0x3a;
const COMMA = 0x2c;

/** @param {string} path @param {{ highWaterMark?: number }} [options] */
export async function* streamChatExport(path, { highWaterMark = 1 << 20 } = {}) {
	const stream = createReadStream(path, { encoding: 'utf8', highWaterMark });

	let phase = 'seek'; // seek -> messages -> done
	let depth = 0;
	let inString = false;
	let escaped = false;

	// seek phase: text before the "messages" key, and detection of that key at nesting depth 1
	let prefix = '';
	let collectKey = false;
	let keyBuffer = '';
	let lastKey = null;
	let lastKeyStart = -1;
	let stringStart = -1;
	let pendingMessagesValue = false;
	let first = true;

	// messages phase
	let pieces = [];
	let elementStart = -1; // index inside the current chunk, or -1 when no element is open

	try {
		for await (let chunk of stream) {
			if (first) {
				first = false;
				if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1); // BOM
			}
			const chunkBase = prefix.length; // absolute position of chunk[0] while seeking
			if (phase === 'seek') {
				prefix += chunk;
				if (prefix.length > MAX_HEADER_CHARS) {
					throw new ExportShapeError('No top-level "messages" array found at the start of the file');
				}
			}

			for (let i = 0; i < chunk.length; i += 1) {
				const code = chunk.charCodeAt(i);

				if (inString) {
					if (escaped) {
						escaped = false;
					} else if (code === BACKSLASH) {
						escaped = true;
					} else if (code === QUOTE) {
						inString = false;
						if (phase === 'seek' && collectKey) {
							lastKey = keyBuffer.length <= 16 ? keyBuffer : null;
							lastKeyStart = stringStart;
							collectKey = false;
						}
					} else if (collectKey && keyBuffer.length <= 16) {
						keyBuffer += chunk[i];
					}
					continue;
				}

				if (code === QUOTE) {
					inString = true;
					if (phase === 'seek' && depth === 1) {
						collectKey = true;
						keyBuffer = '';
						stringStart = chunkBase + i;
					}
					continue;
				}

				if (phase === 'seek') {
					if (code === OPEN_BRACE || code === OPEN_BRACKET) {
						if (code === OPEN_BRACKET && depth === 1 && pendingMessagesValue) {
							depth = 2;
							phase = 'messages';
							const head = prefix.slice(0, lastKeyStart).replace(/,\s*$/, '');
							let header;
							try {
								header = JSON.parse(`${head}}`);
							} catch {
								header = {};
							}
							yield { kind: 'header', header };
							prefix = '';
							continue;
						}
						depth += 1;
						lastKey = null;
						pendingMessagesValue = false;
					} else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
						depth -= 1;
						lastKey = null;
						pendingMessagesValue = false;
					} else if (code === COLON && depth === 1) {
						pendingMessagesValue = lastKey === 'messages';
					} else if (code === COMMA) {
						lastKey = null;
						pendingMessagesValue = false;
					}
					continue;
				}

				// phase === 'messages': depth 2 = inside the array, 3 = inside a message
				if (code === OPEN_BRACE || code === OPEN_BRACKET) {
					if (code === OPEN_BRACE && depth === 2) {
						elementStart = i;
						pieces = [];
					}
					depth += 1;
				} else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
					depth -= 1;
					if (code === CLOSE_BRACE && depth === 2 && elementStart !== -1) {
						const text = pieces.join('') + chunk.slice(pieces.length === 0 ? elementStart : 0, i + 1);
						elementStart = -1;
						pieces = [];
						let raw;
						try {
							raw = JSON.parse(text);
						} catch (error) {
							yield { kind: 'invalid', reason: `message is not valid JSON (${error.message})` };
							continue;
						}
						yield { kind: 'message', raw };
					} else if (code === CLOSE_BRACKET && depth === 1) {
						phase = 'done';
						return;
					}
				}
			}

			if (phase === 'messages' && elementStart !== -1) {
				pieces.push(chunk.slice(pieces.length === 0 ? elementStart : 0));
				elementStart = 0; // the rest of the element continues from the start of the next chunk
			}
		}
	} finally {
		stream.destroy();
	}

	if (phase === 'seek') throw new ExportShapeError('No top-level "messages" array in the file');
	if (phase === 'messages') throw new ExportShapeError('The file ends inside the "messages" array (truncated export?)');
}
