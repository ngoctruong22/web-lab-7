/**
 * Parsing of the command lines the model writes. This is NOT a shell: nothing is ever executed by the
 * operating system. The line is split into words (with quotes), flags are read by a declared schema, and
 * the result goes to an in-process handler.
 *
 *   students count --group M3101 --foreign
 *   ads search "детская коляска" --limit 3
 *   scene template bouncing-ball --count 3 --color red
 *   theme json {"title":"rain","objects":[...]} --ttl 20        (the JSON is taken verbatim, no quoting needed)
 */
export class CliError extends Error {
	/** @param {string} message @param {{ usage?: string }} [options] */
	constructor(message, { usage } = {}) {
		super(message);
		this.name = 'CliError';
		this.usage = usage;
	}
}

/** Splits a line into words. Single and double quotes group words; a backslash escapes the next character. */
export function tokenize(line) {
	const tokens = [];
	let current = '';
	let started = false;
	let quote = null;
	for (let i = 0; i < line.length; i += 1) {
		const char = line[i];
		if (quote) {
			if (char === quote) quote = null;
			else if (char === '\\' && quote === '"' && i + 1 < line.length) current += line[++i];
			else current += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			started = true;
		} else if (char === '\\' && i + 1 < line.length) {
			current += line[++i];
			started = true;
		} else if (/\s/.test(char)) {
			if (started) tokens.push(current);
			current = '';
			started = false;
		} else {
			current += char;
			started = true;
		}
	}
	if (quote) throw new CliError('Unclosed quote in the command');
	if (started) tokens.push(current);
	return tokens;
}

/**
 * Finds the first balanced {...} in `text` (string and escape aware) and returns it with what is around it.
 * Models wrap JSON in quotes, code fences or prose; this takes the object itself. Null when there is none.
 * A JSON that stops before it closes (the model ran out of tokens) is reported as `truncated`.
 */
export function extractJsonObject(text) {
	const start = text.indexOf('{');
	if (start === -1) return null;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i += 1) {
		const char = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === '\\') escaped = true;
			else if (char === '"') inString = false;
		} else if (char === '"') inString = true;
		else if (char === '{') depth += 1;
		else if (char === '}') {
			depth -= 1;
			if (depth === 0) {
				return { json: text.slice(start, i + 1), before: text.slice(0, start), after: text.slice(i + 1), truncated: false };
			}
		}
	}
	return { json: text.slice(start), before: text.slice(0, start), after: '', truncated: true };
}

/**
 * Reads words into positionals and typed flags.
 * schema.flags: { name: 'string' | 'int' | 'number' | 'bool' | ['a', 'b'] (enum) }
 * schema.anyFlag: accept flags that are not declared (they stay strings), used by `scene template --count 3`.
 */
export function parseWords(words, schema = {}) {
	const flags = schema.flags ?? {};
	const positional = [];
	const values = {};
	for (let i = 0; i < words.length; i += 1) {
		const word = words[i];
		if (!word.startsWith('--') || word === '--') {
			positional.push(word);
			continue;
		}
		const equals = word.indexOf('=');
		const name = (equals === -1 ? word.slice(2) : word.slice(2, equals)).toLowerCase();
		const declared = flags[name];
		if (declared === undefined && !schema.anyFlag) throw new CliError(`Unknown flag --${name}`, { usage: schema.usage });

		let raw;
		if (equals !== -1) raw = word.slice(equals + 1);
		else if (declared === 'bool') raw = true;
		else if (i + 1 < words.length && !words[i + 1].startsWith('--')) raw = words[++i];
		else raw = true;

		values[name] = coerce(name, raw, declared ?? 'string', schema.usage);
	}
	return { positional, flags: values };
}

function coerce(name, raw, type, usage) {
	if (type === 'bool') {
		if (raw === true || raw === 'true' || raw === '1' || raw === 'yes') return true;
		if (raw === 'false' || raw === '0' || raw === 'no') return false;
		throw new CliError(`--${name} is a switch without a value`, { usage });
	}
	if (raw === true) throw new CliError(`--${name} needs a value`, { usage });
	if (Array.isArray(type)) {
		const value = String(raw).toLowerCase();
		if (!type.includes(value)) throw new CliError(`--${name} must be one of: ${type.join(', ')}`, { usage });
		return value;
	}
	if (type === 'int' || type === 'number') {
		const number = Number(raw);
		if (!Number.isFinite(number) || (type === 'int' && !Number.isInteger(number))) {
			throw new CliError(`--${name} must be ${type === 'int' ? 'a whole number' : 'a number'}`, { usage });
		}
		return number;
	}
	return String(raw);
}

/** First word and the rest of the line, verbatim (for `json` commands that take the rest as data). */
export function splitFirstWord(text) {
	const trimmed = text.trimStart();
	const match = /^(\S+)\s*([\s\S]*)$/.exec(trimmed);
	return match ? { word: match[1], rest: match[2] } : { word: '', rest: '' };
}
