/**
 * Turns what a model wrote into command lines for the CLI. Local models are inconsistent about HOW they
 * call a function, so every format seen in practice is accepted:
 *
 *   1. a native tool call            cli({"command": "students count"})   (also "cmd", "input", "line")
 *   2. a prompt-style line           $ students count --group M3101
 *   3. a fenced block                ```sh\nstudents count\n```   (sh, bash, shell, cli, console, text)
 *   4. Hermes/Qwen tags              <tool_call>{"name":"cli","arguments":{"command":"..."}}</tool_call>
 *   5. a bare JSON call              {"name":"cli","arguments":{"command":"..."}}   or   {"command":"..."}
 *
 * Priority is in that order; the first format that yields something wins, so a model that answers with a
 * normal sentence and an example command in a fence is not misread when it also made a real tool call.
 */
const COMMAND_KEYS = ['command', 'cmd', 'input', 'line', 'query'];
const TOOL_NAMES = new Set(['cli', 'run', 'sh', 'shell', 'exec', 'command']);
const FENCE = /```([a-z]*)[ \t]*\n([\s\S]*?)```/gi;
const SHELL_LANGUAGES = new Set(['', 'sh', 'bash', 'shell', 'cli', 'console', 'text', 'zsh']);
const TAGGED = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;

function fromArguments(args) {
	if (typeof args === 'string') return args.trim() || null;
	if (typeof args !== 'object' || args === null) return null;
	for (const key of COMMAND_KEYS) if (typeof args[key] === 'string' && args[key].trim() !== '') return args[key].trim();
	return null;
}

function fromJsonCall(value) {
	if (typeof value !== 'object' || value === null) return null;
	const direct = fromArguments(value);
	if (direct) return direct;
	const name = value.name ?? value.tool ?? value.function?.name;
	if (typeof name === 'string' && TOOL_NAMES.has(name.toLowerCase())) {
		let args = value.arguments ?? value.parameters ?? value.function?.arguments;
		if (typeof args === 'string') {
			try {
				args = JSON.parse(args);
			} catch {
				return args.trim() || null;
			}
		}
		return fromArguments(args);
	}
	return null;
}

function safeJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * @param {{ text?: string, toolCalls?: Array<{ name?: string, arguments?: unknown }> }} reply
 * @returns {{ commands: Array<{ line: string, via: string }>, text: string }} `text` is what remains for the user
 */
export function parseModelReply({ text = '', toolCalls = [] } = {}) {
	// 1. native tool calls
	const native = [];
	for (const call of toolCalls) {
		if (call.name && !TOOL_NAMES.has(String(call.name).toLowerCase())) {
			native.push({ line: '', via: 'tool', id: call.id, invalid: `Unknown tool "${call.name}". The only tool is cli(command).` });
			continue;
		}
		const line = fromArguments(call.arguments);
		native.push(line ? { line, via: 'tool', id: call.id } : { line: '', via: 'tool', id: call.id, invalid: 'cli needs a "command" string, e.g. cli({"command":"find dark mode"}).' });
	}
	if (native.length > 0) return { commands: native, text };

	// 4. <tool_call> tags
	const tagged = [];
	let rest = text;
	for (const match of text.matchAll(TAGGED)) {
		const line = fromJsonCall(safeJson(match[1]));
		if (line) tagged.push({ line, via: 'tag' });
		rest = rest.replace(match[0], '');
	}
	if (tagged.length > 0) return { commands: tagged, text: rest.trim() };

	// 2. "$ command" lines: the command runs to the end of the text (a JSON argument may span lines)
	const prompt = /^[ \t]*\$[ \t]+(\S[\s\S]*)$/m.exec(text);
	if (prompt) {
		const before = text.slice(0, prompt.index).trim();
		return { commands: [{ line: prompt[1].replace(/\n?```\s*$/, '').trim(), via: 'prompt' }], text: before };
	}

	// 3. fenced blocks: a shell-like (or untagged) block whose first line starts with a word is a command;
	//    a json block is a command only if it is a call ({"command": ...} / {"name":"cli", ...}), never plain data
	for (const match of text.matchAll(FENCE)) {
		const language = match[1].toLowerCase();
		const body = match[2].trim();
		if (body === '') continue;
		const jsonCall = body.startsWith('{') ? fromJsonCall(safeJson(body)) : null;
		if (jsonCall) return { commands: [{ line: jsonCall, via: 'fence' }], text: text.replace(match[0], '').trim() };
		if (SHELL_LANGUAGES.has(language) && /^\$?\s*[a-z][a-z0-9-]*(\s|$)/i.test(body) && !body.startsWith('{')) {
			return { commands: [{ line: body.replace(/^\$\s*/, ''), via: 'fence' }], text: text.replace(match[0], '').trim() };
		}
	}

	// 5. the whole reply is a JSON call
	const trimmed = text.trim();
	if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
		const line = fromJsonCall(safeJson(trimmed));
		if (line) return { commands: [{ line, via: 'json' }], text: '' };
	}

	return { commands: [], text: text.trim() };
}
