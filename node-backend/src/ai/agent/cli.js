import { CliError, parseWords, splitFirstWord, tokenize } from './cli-parser.js';
import { clip } from './skills/common.js';

/**
 * The command line the model works through. Nothing here is a shell: a line is parsed into a skill name, a
 * subcommand and typed flags, and an in-process handler runs. What the model sees of a skill is staged:
 *
 *   1. a one-line summary of the few skills that fit the request (chosen by meaning, see candidates());
 *   2. after `use <skill>`: that skill's command list, and its guide in the instructions;
 *   3. only when asked: the long material (`scene schema`, `docs read ...`).
 *
 * Core commands: use <skill> | find <words> | skills | help [skill].
 */
export class AgentCli {
	/**
	 * @param {{ skills: object[], guides: Map<string, {summary: string, body: string, text: string}>, index: import('./semantic-index.js').SemanticIndex, settings: {agentOutputChars: number} }} options
	 */
	constructor({ skills, guides, index, settings }) {
		this.skills = new Map(skills.map((skill) => [skill.name, skill]));
		this.guides = guides;
		this.index = index;
		this.settings = settings;
		for (const name of this.skills.keys()) {
			if (!guides.has(name)) throw new Error(`Skill "${name}" has no guide file (${name}.md)`);
		}
		this.index.setItems([...this.skills.keys()].map((name) => ({ id: name, name, text: guides.get(name).text })));
	}

	get names() {
		return [...this.skills.keys()];
	}

	summary(name) {
		return this.guides.get(name)?.summary ?? '';
	}

	usageLines(name) {
		return this.skills.get(name).commands.map((command) => command.usage).join('\n');
	}

	guideBody(name) {
		return this.guides.get(name)?.body ?? '';
	}

	/** Skills that fit a request, best first. Never throws: without embeddings the index falls back to words. */
	async candidates(query, { limit = 4, signal } = {}) {
		const hits = await this.index.search(query, { limit, signal });
		return hits.map((hit) => ({ name: hit.item.name, summary: this.summary(hit.item.name), score: hit.score, via: hit.via }));
	}

	#describe(line) {
		return clip(line.replace(/\s+/g, ' ').trim(), 90);
	}

	/** @returns {Promise<{ ok: boolean, text: string, effects: object[], command: string }>} */
	async execute(line, session, ctx) {
		const command = this.#describe(line);
		try {
			const outcome = await this.#run(line, session, ctx);
			const result = typeof outcome === 'string' ? { text: outcome } : outcome;
			return { ok: true, text: this.#cap(result.text ?? ''), effects: result.effects ?? [], command };
		} catch (error) {
			if (error instanceof CliError) {
				return { ok: false, text: this.#cap(`${error.message}${error.usage ? `\nusage: ${error.usage}` : ''}`), effects: [], command };
			}
			// an expired or forbidden token must reach the client as such, never be explained away to the model
			if (error.statusCode === 401 || error.statusCode === 403) throw error;
			if (ctx.signal?.aborted) throw error;
			return { ok: false, text: this.#cap(`Command failed: ${error.message}`), effects: [], command };
		}
	}

	#cap(text) {
		const max = this.settings.agentOutputChars;
		return text.length > max ? `${text.slice(0, max).trimEnd()}\n…(output cut at ${max} characters; narrow the request)` : text;
	}

	#skillOrThrow(name) {
		const wanted = name.toLowerCase();
		if (this.skills.has(wanted)) return wanted;
		const close = this.names.filter((candidate) => candidate.startsWith(wanted.slice(0, 3)) || wanted.startsWith(candidate.slice(0, 3)));
		throw new CliError(`No skill "${clip(name, 30)}".${close.length > 0 ? ` Did you mean: ${close.join(', ')}?` : ''} Skills: ${this.names.join(', ')}`);
	}

	async #run(line, session, ctx) {
		const tokens = tokenize(line);
		if (tokens.length === 0) throw new CliError('Empty command. Run `skills` to list skills or `find <words>` to look for one.');
		const first = tokens[0].toLowerCase();

		if (first === 'use' || first === 'help') {
			if (tokens.length === 1) {
				if (first === 'use') throw new CliError('use needs a skill name', { usage: `use <${this.names.join('|')}>` });
				return `Skills: ${this.names.join(', ')}.\nRun \`use <skill>\` for the commands of one, or \`find <words>\` to search.`;
			}
			const name = this.#skillOrThrow(tokens[1]);
			session.active = name;
			return `Active skill: ${name}\n${this.usageLines(name)}`;
		}
		if (first === 'skills') return this.names.map((name) => `${name}: ${clip(this.summary(name), 80)}`).join('\n');
		if (first === 'find') {
			if (tokens.length === 1) throw new CliError('find needs a few words describing what you need', { usage: 'find <words>' });
			const hits = await this.candidates(tokens.slice(1).join(' '), { limit: 5, signal: ctx.signal });
			if (hits.length === 0) return `No skill matches. Skills: ${this.names.join(', ')}`;
			return `${hits.map((hit) => `${hit.name}: ${clip(hit.summary, 110)}`).join('\n')}\nRun \`use <skill>\` to see its commands.`;
		}

		if (!this.skills.has(first)) {
			const similar = this.names.find((name) => name.startsWith(first.slice(0, 3)));
			throw new CliError(`Unknown command "${clip(tokens[0], 30)}".${similar ? ` Did you mean "${similar}"?` : ''} Skills: ${this.names.join(', ')}. Use \`find <words>\` to look for one.`);
		}

		const skill = this.skills.get(first);
		session.active = first;
		if (tokens.length === 1) return `${first} commands:\n${this.usageLines(first)}`;

		const wanted = tokens[1].toLowerCase();
		const command = skill.commands.find((item) => item.name === wanted);
		if (!command) throw new CliError(`${first} has no command "${clip(tokens[1], 30)}".\n${this.usageLines(first)}`);

		const afterSkill = splitFirstWord(line).rest;
		const rest = splitFirstWord(afterSkill).rest;
		const parsed = command.raw
			? { positional: [], flags: {}, rest }
			: { ...parseWords(tokens.slice(2), { flags: command.flags, anyFlag: command.anyFlag, usage: command.usage }), rest };
		if ((command.min ?? 0) > parsed.positional.length) throw new CliError('Missing argument', { usage: command.usage });
		return command.run(parsed, ctx, session);
	}
}
