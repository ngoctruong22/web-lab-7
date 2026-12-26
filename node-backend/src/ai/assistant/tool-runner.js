import { clipResult } from './student-tools.js';
import { validateArguments } from './schema-validator.js';

/**
 * Drives the model <-> tools conversation and reports it as events:
 *   delta {text}              a piece of the answer (live)
 *   retract {}                the text streamed in this round turned out to be preamble to a tool call: drop it
 *   tool.start {id,name,args} / tool.end {id,name,ok,summary}
 *   final {text}              the finished answer
 * The loop is bounded: at most `maxRounds` model calls with tools, then one more without tools that must answer.
 */
export async function* runToolLoop({ llm, messages, tools, ctx, maxRounds, signal }) {
	const registry = new Map(tools.map((tool) => [tool.name, tool]));
	const specs = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
	const conversation = [...messages];
	const seenCalls = new Set();
	let toolCounter = 0;

	for (let round = 0; round <= maxRounds; round += 1) {
		const lastRound = round === maxRounds;
		let text = '';
		let calls = [];
		for await (const event of llm.chat({ messages: conversation, tools: lastRound ? undefined : specs, signal })) {
			if (event.type === 'delta') {
				text += event.text;
				yield { type: 'delta', text: event.text };
			} else if (event.type === 'tool_calls') {
				calls = event.calls.filter((call) => call.name);
			}
		}

		if (calls.length === 0 || lastRound) {
			yield { type: 'final', text: text.trim() };
			return;
		}
		if (text !== '') yield { type: 'retract' };

		conversation.push({ role: 'assistant', content: '', toolCalls: calls });
		for (const call of calls) {
			toolCounter += 1;
			const id = `t${toolCounter}`;
			const tool = registry.get(call.name);
			const signature = `${call.name}:${JSON.stringify(call.arguments)}`;
			yield { type: 'tool.start', id, name: call.name, args: call.arguments };

			let payload;
			let ok = true;
			let summary = '';
			if (!tool) {
				ok = false;
				payload = { error: `Unknown tool "${call.name}". Available: ${[...registry.keys()].join(', ')}` };
			} else if (seenCalls.has(signature)) {
				ok = false;
				payload = { error: 'This exact call was already made. Use its earlier result.' };
			} else {
				seenCalls.add(signature);
				const validated = validateArguments(tool.parameters, call.arguments);
				if (!validated.ok) {
					ok = false;
					payload = { error: `Invalid arguments: ${validated.errors.join('; ')}` };
				} else {
					try {
						const result = await tool.execute(validated.value, ctx);
						payload = result;
						summary = tool.summarize?.(result) ?? 'ok';
					} catch (error) {
						if (signal?.aborted) throw error;
						// 401/403 from Java must reach the client as such; everything else goes back to the model
						if (error.statusCode === 401 || error.statusCode === 403) {
							const authError = new Error(error.statusCode === 401 ? 'Access token is invalid or expired' : 'You are not allowed to read this data');
							authError.statusCode = error.statusCode;
							throw authError;
						}
						ok = false;
						payload = { error: `Tool failed: ${error.message}` };
					}
				}
			}
			if (!ok) summary = payload.error;
			conversation.push({ role: 'tool', id: call.id, name: call.name, content: clipResult(payload) });
			yield { type: 'tool.end', id, name: call.name, ok, summary };
		}
	}
}
