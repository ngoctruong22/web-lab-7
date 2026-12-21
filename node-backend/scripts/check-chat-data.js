#!/usr/bin/env node
/**
 * Self-check for whoever writes a chat data provider (the Telegram data-processing module).
 *
 *   CHAT_DATA_PROVIDER=jsonl CHAT_DATA_PATH=./chat.jsonl npm run check:chat-data
 *   CHAT_DATA_PROVIDER=module CHAT_DATA_MODULE=./my-provider.mjs npm run check:chat-data
 *   CHAT_DATA_PROVIDER=telegram-export CHAT_DATA_PATH=./result.json npm run check:chat-data
 *
 * It loads the provider exactly like the service does, reads every message and verifies the contract
 * (src/ai/data/chat-data.d.ts): field types, ISO dates, string ids, order, unique ids, reply links,
 * getMessage() round trip. Then it shows what the cleaning and chunking stages would make of the data.
 * Exit code 1 when the contract is broken.
 */
import { loadAiConfig } from '../src/ai/config.js';
import { collect, createChatDataProvider, validateMessage } from '../src/ai/data/index.js';
import { chunkConversation } from '../src/ai/rag/chunking.js';
import { cleanMessages } from '../src/ai/rag/cleaning.js';

const problems = [];
const problem = (text) => {
	if (problems.length < 30) problems.push(text);
};

const fatal = (error) => {
	console.error(`\nCONTRACT BROKEN: ${error.message}`);
	process.exit(1);
};

const config = loadAiConfig();
const provider = await createChatDataProvider(config.chatData).catch(fatal);
console.log(`provider: ${provider.id}`);

const info = await provider.describe().catch(fatal);
console.log(`dataset : "${info.title}" (${info.chatId}), source ${info.source}`);
console.log(`period  : ${info.period ? `${info.period.from} .. ${info.period.to}` : 'empty'}`);
console.log(`messages: ${info.messageCount} declared`);
if (info.schemaVersion !== 1) problem(`describe().schemaVersion must be 1, got ${info.schemaVersion}`);

const diagnostics = info.extra?.diagnostics;
if (diagnostics) {
	console.log(`source  : ${diagnostics.rawMessages ?? '?'} raw messages -> ${diagnostics.converted ?? '?'} converted, ${diagnostics.skipped ?? 0} skipped`);
	for (const warning of diagnostics.warnings ?? []) console.log(`warning : ${warning}`);
	for (const example of diagnostics.skippedExamples ?? []) console.log(`skipped : message ${example.id ?? '?'}: ${example.reason}`);
}

const messages = await collect(provider.messages()).catch(fatal);
if (messages.length !== info.messageCount) problem(`describe().messageCount is ${info.messageCount} but messages() returned ${messages.length}`);

const ids = new Set();
let previous = null;
let replies = 0;
let danglingReplies = 0;
for (const message of messages) {
	for (const issue of validateMessage(message)) problem(`message ${message.id}: ${issue}`);
	if (ids.has(message.id)) problem(`message ${message.id}: duplicate id`);
	ids.add(message.id);
	if (previous && previous.date > message.date) problem(`message ${message.id}: not in chronological order (after ${previous.id})`);
	previous = message;
}
for (const message of messages) {
	if (message.replyToId) {
		replies += 1;
		if (!ids.has(message.replyToId)) danglingReplies += 1;
	}
}
if (danglingReplies > 0) console.log(`note    : ${danglingReplies} of ${replies} replies point to a message that is not in the data (allowed, e.g. deleted or older than the export)`);

for (const message of messages.slice(0, 5)) {
	const again = await provider.getMessage(message.id);
	if (!again || again.id !== message.id) problem(`getMessage("${message.id}") did not return the message`);
}
if ((await provider.getMessage('this-id-does-not-exist-0')) !== null) problem('getMessage() of an unknown id must resolve to null');
if (messages.length > 3) {
	const resumed = await collect(provider.messages({ afterId: messages[1].id, limit: 2 }));
	if (resumed[0]?.id !== messages[2].id) problem('messages({ afterId }) must continue after that id (exclusive)');
}

const kinds = messages.reduce((acc, message) => ({ ...acc, [message.kind]: (acc[message.kind] ?? 0) + 1 }), {});
console.log(`kinds   : ${JSON.stringify(kinds)}; with replies ${replies}; with attachments ${messages.filter((m) => m.attachments?.length).length}`);

if (problems.length === 0) {
	const cleaned = cleanMessages(messages);
	const chunked = chunkConversation(cleaned.messages, { maxChars: config.rag.chunkMaxChars, burstMinutes: config.rag.burstMinutes });
	console.log(`cleaning: kept ${cleaned.report.kept} of ${cleaned.report.input}; dropped ${JSON.stringify(cleaned.report.dropped)}`);
	console.log(`chunks  : ${chunked.stats.chunks} (avg ${chunked.stats.avgChars} chars, max ${chunked.stats.maxChars}, with replies ${chunked.stats.multiMessageChunks}, split ${chunked.stats.splitChunks})`);
}

await provider.close?.();
if (problems.length > 0) {
	console.error(`\nCONTRACT BROKEN (${problems.length}${problems.length === 30 ? '+' : ''} problems):`);
	for (const item of problems) console.error(`  - ${item}`);
	process.exit(1);
}
console.log('\nOK: the provider satisfies the chat data contract.');
