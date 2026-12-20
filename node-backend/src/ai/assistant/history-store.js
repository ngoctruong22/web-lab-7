import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Conversation history of the assistant, kept on the Node.js server (the service that owns the model
 * calls and builds the next prompt from it). One JSON file per user, named after a hash of the verified
 * username: a user can only ever reach their own file because the username comes from the Java backend's
 * answer about the access token, never from the request. Writes are atomic (temp file + rename) and
 * serialised per user.
 *
 * Stored: normal Q&A (questions, answers, RAG sources). NOT stored: playground (/idiot) requests, service
 * commands (/help, /status, ...). See assistant-service.js for which command persists.
 */
export class HistoryStore {
	constructor({ dir, maxConversations = 30, maxMessages = 200 }) {
		this.dir = dir;
		this.maxConversations = maxConversations;
		this.maxMessages = maxMessages;
		this.locks = new Map();
	}

	#file(user) {
		return join(this.dir, `${createHash('sha256').update(user).digest('hex').slice(0, 32)}.json`);
	}

	async #read(user) {
		try {
			const data = JSON.parse(await readFile(this.#file(user), 'utf8'));
			if (data.user === user && Array.isArray(data.conversations)) return data;
		} catch {
			// no file yet or unreadable: start empty
		}
		return { version: 1, user, conversations: [] };
	}

	async #write(user, data) {
		await mkdir(this.dir, { recursive: true });
		const target = this.#file(user);
		const temporary = `${target}.${randomUUID()}.tmp`;
		await writeFile(temporary, JSON.stringify(data));
		await rename(temporary, target);
	}

	/** Runs `work(data)` exclusively for this user; saves when it returns { save: true }. */
	async #transaction(user, work) {
		const previous = this.locks.get(user) ?? Promise.resolve();
		const run = previous.then(async () => {
			const data = await this.#read(user);
			const outcome = await work(data);
			if (outcome?.save) await this.#write(user, data);
			return outcome?.value;
		});
		this.locks.set(user, run.catch(() => {}));
		return run;
	}

	async list(user) {
		const data = await this.#read(user);
		return data.conversations
			.map(({ id, title, createdAt, updatedAt, messages }) => ({ id, title, createdAt, updatedAt, messageCount: messages.length }))
			.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
	}

	async get(user, id) {
		const data = await this.#read(user);
		return data.conversations.find((conversation) => conversation.id === id) ?? null;
	}

	create(user) {
		return this.#transaction(user, (data) => {
			const now = new Date().toISOString();
			const conversation = { id: randomUUID(), title: 'Новый диалог', createdAt: now, updatedAt: now, messages: [] };
			data.conversations.push(conversation);
			if (data.conversations.length > this.maxConversations) {
				data.conversations.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
				data.conversations.length = this.maxConversations;
			}
			return { save: true, value: conversation };
		});
	}

	/** Appends messages; returns the updated conversation or null when it does not exist for this user. */
	append(user, id, messages) {
		return this.#transaction(user, (data) => {
			const conversation = data.conversations.find((item) => item.id === id);
			if (!conversation) return { save: false, value: null };
			const now = new Date().toISOString();
			for (const message of messages) {
				conversation.messages.push({ id: randomUUID(), ts: now, ...message });
			}
			if (conversation.messages.length > this.maxMessages) {
				conversation.messages.splice(0, conversation.messages.length - this.maxMessages);
			}
			if (conversation.title === 'Новый диалог') {
				const first = conversation.messages.find((message) => message.role === 'user');
				if (first) conversation.title = first.content.replace(/\s+/g, ' ').slice(0, 60);
			}
			conversation.updatedAt = now;
			return { save: true, value: conversation };
		});
	}

	clear(user, id) {
		return this.#transaction(user, (data) => {
			const conversation = data.conversations.find((item) => item.id === id);
			if (!conversation) return { save: false, value: false };
			conversation.messages = [];
			conversation.title = 'Новый диалог';
			conversation.updatedAt = new Date().toISOString();
			return { save: true, value: true };
		});
	}

	remove(user, id) {
		return this.#transaction(user, (data) => {
			const index = data.conversations.findIndex((item) => item.id === id);
			if (index === -1) return { save: false, value: false };
			data.conversations.splice(index, 1);
			return { save: true, value: true };
		});
	}

	async deleteAll(user) {
		await rm(this.#file(user), { force: true });
	}
}

/**
 * Context for the next model call: the most recent messages that fit the character budget, never
 * starting with an assistant message (the model should see the question before its answer).
 */
export function buildHistoryContext(conversation, maxChars) {
	if (!conversation) return [];
	const picked = [];
	let used = 0;
	for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
		const message = conversation.messages[index];
		const length = message.content.length + 20;
		if (used + length > maxChars && picked.length > 0) break;
		picked.unshift({ role: message.role, content: message.content });
		used += length;
	}
	while (picked.length > 0 && picked[0].role !== 'user') picked.shift();
	return picked;
}
