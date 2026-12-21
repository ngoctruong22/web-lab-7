#!/usr/bin/env node
/**
 * Converts Telegram Desktop's result.json into the exchange format of the project: one NormalizedMessage
 * per line (.jsonl), with a first line {"_meta": {...}}. Useful to look at what the module makes of the data,
 * to hand the data to somebody who does not have the export, or to feed CHAT_DATA_PROVIDER=jsonl.
 *
 *   npm run telegram:convert -- <result.json> <out.jsonl> [--utc-offset=180] [--date-source=date]
 *                               [--chat="name or id"] [--chat-id=my-chat] [--strict]
 *
 * It prints the same diagnostics as `npm run check:chat-data`.
 */
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { TelegramExportProvider } from '../src/ai/data/telegram/index.js';

const args = process.argv.slice(2);
const flags = Object.fromEntries(args.filter((arg) => arg.startsWith('--')).map((arg) => {
	const [name, ...value] = arg.slice(2).split('=');
	return [name, value.length > 0 ? value.join('=') : true];
}));
const [input, output] = args.filter((arg) => !arg.startsWith('--'));

if (!input || !output) {
	console.error('Usage: npm run telegram:convert -- <result.json> <out.jsonl> [--utc-offset=MINUTES] [--date-source=unixtime|date] [--chat=NAME_OR_ID] [--chat-id=ID] [--strict]');
	process.exit(2);
}

const provider = new TelegramExportProvider({
	path: resolve(input),
	chatId: typeof flags['chat-id'] === 'string' ? flags['chat-id'] : undefined,
	utcOffsetMinutes: flags['utc-offset'] ? Number(flags['utc-offset']) : 0,
	dateSource: flags['date-source'] === 'date' ? 'date' : 'unixtime',
	chat: typeof flags.chat === 'string' ? flags.chat : undefined,
	strict: flags.strict === true,
});

try {
	const info = await provider.describe();
	const out = createWriteStream(resolve(output), { encoding: 'utf8' });
	out.write(`${JSON.stringify({ _meta: { title: info.title, chatId: info.chatId } })}\n`);
	let written = 0;
	for await (const message of provider.messages()) {
		if (!out.write(`${JSON.stringify(message)}\n`)) await once(out, 'drain');
		written += 1;
	}
	out.end();
	await once(out, 'finish');

	const diagnostics = provider.diagnostics();
	console.log(`"${info.title}" (${info.chatId}): ${written} messages written to ${output}`);
	console.log(`period : ${info.period ? `${info.period.from} .. ${info.period.to}` : 'empty'}`);
	console.log(`source : ${diagnostics.rawMessages} raw messages, ${diagnostics.skipped ?? 0} skipped`);
	for (const warning of diagnostics.warnings) console.log(`warning: ${warning}`);
	for (const example of diagnostics.skippedExamples) console.log(`skipped: message ${example.id ?? '?'}: ${example.reason}`);
} catch (error) {
	console.error(`Conversion failed: ${error.message}`);
	process.exit(1);
}
