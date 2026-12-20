/**
 * Incremental parser of a text/event-stream body. Chunks of the network do not respect event
 * boundaries (an event can be split anywhere, even inside a UTF-8 character, which TextDecoder in
 * streaming mode handles), so the parser keeps the unfinished tail between calls.
 */
export interface SseMessage {
	event: string;
	data: string;
}

export class SseParser {
	private buffer = '';

	push(chunk: string): SseMessage[] {
		this.buffer += chunk.replace(/\r\n?/g, '\n');
		const messages: SseMessage[] = [];
		let boundary: number;
		while ((boundary = this.buffer.indexOf('\n\n')) !== -1) {
			const block = this.buffer.slice(0, boundary);
			this.buffer = this.buffer.slice(boundary + 2);
			const message = parseBlock(block);
			if (message) messages.push(message);
		}
		return messages;
	}
}

function parseBlock(block: string): SseMessage | null {
	let event = 'message';
	const data: string[] = [];
	for (const line of block.split('\n')) {
		if (line === '' || line.startsWith(':')) continue; // comment / keep-alive
		const colon = line.indexOf(':');
		const field = colon === -1 ? line : line.slice(0, colon);
		const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
		if (field === 'event') event = value;
		else if (field === 'data') data.push(value);
	}
	return data.length === 0 ? null : { event, data: data.join('\n') };
}
