import { SseParser } from './sse';

describe('SseParser', () => {
	it('parses events split at arbitrary points of the stream', () => {
		const parser = new SseParser();
		const stream =
			'event: delta\ndata: {"text":"При"}\n\nevent: done\ndata: {"saved":true}\n\n';
		const messages = [];
		for (let i = 0; i < stream.length; i += 7)
			messages.push(...parser.push(stream.slice(i, i + 7)));
		expect(messages).toEqual([
			{ event: 'delta', data: '{"text":"При"}' },
			{ event: 'done', data: '{"saved":true}' },
		]);
	});

	it('ignores keep-alive comments, handles CRLF and multi-line data', () => {
		const parser = new SseParser();
		const out = parser.push(': keep-alive\n\nevent: x\r\ndata: a\r\ndata: b\r\n\r\n');
		expect(out).toEqual([{ event: 'x', data: 'a\nb' }]);
	});

	it('waits for the blank line before emitting', () => {
		const parser = new SseParser();
		expect(parser.push('event: a\ndata: 1\n')).toEqual([]);
		expect(parser.push('\n')).toEqual([{ event: 'a', data: '1' }]);
	});
});
