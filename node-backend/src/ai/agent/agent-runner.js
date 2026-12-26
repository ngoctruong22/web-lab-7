import { completeChat } from '../llm/index.js';
import { buildAgentSystemPrompt, CLI_TOOL } from './agent-prompt.js';
import { parseModelReply } from './response-parser.js';

const MAX_COMMANDS_PER_ROUND = 3;
const OMITTED = /^\[output omitted/;

const size = (message) => (message.content?.length ?? 0) + (message.toolCalls ? JSON.stringify(message.toolCalls).length : 0);
const isOutput = (message) => message.role === 'tool' || (message.role === 'user' && message.content?.startsWith('[cli output]'));
const firstLine = (text) => text.split('\n').find((line) => line.trim() !== '')?.trim() ?? '';

/**
 * Keeps the conversation inside a character budget by shrinking the OLDEST command outputs first (the newest
 * two always stay whole). Questions, answers and the system prompt are never touched.
 */
export function pruneContext(messages, budgetChars) {
	let total = messages.reduce((sum, message) => sum + size(message), 0);
	if (total <= budgetChars) return 0;
	const outputs = messages.filter((message) => isOutput(message) && !OMITTED.test(message.content ?? '')).slice(0, -2);
	let pruned = 0;
	for (const message of outputs) {
		if (total <= budgetChars) break;
		const before = size(message);
		const prefix = message.role === 'user' ? `[cli output] ` : '';
		message.content = `${prefix}[output omitted: ${before} characters]`;
		total -= before - size(message);
		pruned += 1;
	}
	return pruned;
}

/**
 * One user message, handled by the model alone: it reads the short list of skills that fit, picks one, runs
 * commands, reads their output and answers. Events:
 *   delta / retract            streamed text (retract: it was only a preamble to a command)
 *   tool.start / tool.end      one per command (the name is the command line)
 *   ui | playground | theme.clear   effects of commands, for the browser
 *   final {text, commands, active}
 */
export async function* runAgent({ llm, cli, session, ctx, history, question, settings, agentName, signal }) {
	const protocol = settings.agentProtocol;
	const date = new Date().toISOString().slice(0, 10);

	// 1. which skills fit this request? (a follow-up like "do it again" borrows the previous question)
	const previous = [...history].reverse().find((message) => message.role === 'user')?.content ?? '';
	const query = question.split(/\s+/).length < 4 && previous ? `${previous}\n${question}` : question;
	let candidates = [];
	let allSkills = settings.agentSkillSelection === 'all';
	if (!allSkills) {
		try {
			candidates = await cli.candidates(query, { limit: settings.agentSkillTopK, signal });
		} catch (error) {
			if (signal?.aborted) throw error;
		}
		if (candidates.length === 0) allSkills = true; // nothing matched or search unavailable: the short full list still works
	}

	const system = () => ({
		role: 'system',
		content: buildAgentSystemPrompt({ agentName, identity: ctx.identity, date, protocol, candidates, allSkills, active: session.active, cli, viewportHint: ctx.viewportHint, uiState: ctx.uiState }),
	});
	const messages = [system(), ...history, { role: 'user', content: question }];
	const log = [];
	const seen = new Set();
	let counter = 0;
	let lastText = '';

	for (let round = 0; round <= settings.agentMaxRounds; round += 1) {
		const lastRound = round === settings.agentMaxRounds;
		messages[0] = system();
		pruneContext(messages, settings.agentContextChars);

		let text = '';
		let toolCalls = [];
		for await (const event of llm.chat({ messages, tools: protocol === 'tool' && !lastRound ? [CLI_TOOL] : undefined, maxTokens: settings.agentMaxTokens, signal })) {
			if (event.type === 'delta') {
				text += event.text;
				yield { type: 'delta', text: event.text };
			} else if (event.type === 'tool_calls') toolCalls = event.calls;
		}

		const parsed = lastRound ? { commands: [], text } : parseModelReply({ text, toolCalls });
		if (parsed.commands.length === 0) {
			yield { type: 'final', text: parsed.text.trim() || lastText, commands: log, active: session.active };
			return;
		}
		if (text !== '') yield { type: 'retract' }; // what was streamed was only a preamble to a command

		const batch = parsed.commands.slice(0, MAX_COMMANDS_PER_ROUND);
		const outputs = [];
		for (const command of batch) {
			counter += 1;
			const id = `t${counter}`;
			if (command.invalid) {
				yield { type: 'tool.start', id, name: '(invalid call)', args: {} };
				yield { type: 'tool.end', id, name: '(invalid call)', ok: false, summary: command.invalid };
				outputs.push({ command, text: command.invalid, ok: false });
				continue;
			}
			yield { type: 'tool.start', id, name: command.line.replace(/\s+/g, ' ').slice(0, 90), args: { command: command.line } };
			let result;
			if (seen.has(command.line)) {
				result = { ok: false, text: 'You already ran this exact command; use its earlier output.', effects: [], command: command.line.slice(0, 90) };
			} else {
				seen.add(command.line);
				result = await cli.execute(command.line, session, ctx);
			}
			for (const effect of result.effects) yield effect;
			log.push({ name: result.command, ok: result.ok });
			if (result.ok && result.text) lastText = result.text;
			yield { type: 'tool.end', id, name: result.command, ok: result.ok, summary: firstLine(result.text).slice(0, 140) };
			outputs.push({ command, text: result.text, ok: result.ok });
		}

		if (protocol === 'tool') {
			messages.push({ role: 'assistant', content: '', toolCalls: batch.map((command, index) => ({ id: command.id ?? `call_${round}_${index}`, name: 'cli', arguments: { command: command.line } })) });
			outputs.forEach((output, index) => messages.push({ role: 'tool', id: batch[index].id ?? `call_${round}_${index}`, name: 'cli', content: output.text || '(no output)' }));
		} else {
			messages.push({ role: 'assistant', content: batch.map((command) => `$ ${command.line}`).join('\n') });
			messages.push({ role: 'user', content: outputs.map((output) => `[cli output] $ ${output.command.line.slice(0, 120)}\n${output.text || '(no output)'}`).join('\n\n') });
		}
	}
}
