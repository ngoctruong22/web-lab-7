import { completeChat } from '../llm/index.js';
import { playgroundSystemPrompt, BUILD_SCENE_TOOL, SCHEMA_DOC } from './prompt.js';
import { EFFECTS, LIMITS, normalizeScene, OBJECT_TYPES, SCENE_VERSION } from './scene.js';
import { buildFromTemplate, guessTemplate, listTemplates } from './templates.js';

const MAX_PROMPT_CHARS = 400;

export class BadPromptError extends Error {
	constructor(message) {
		super(message);
		this.name = 'BadPromptError';
		this.statusCode = 400;
	}
}

function extractJson(text) {
	const start = text.indexOf('{');
	const end = text.lastIndexOf('}');
	if (start === -1 || end <= start) return null;
	try {
		return JSON.parse(text.slice(start, end + 1));
	} catch {
		return null;
	}
}

/** Turns whatever build_scene arguments the model produced into a valid scene, or a list of errors. */
export function resolveSceneArguments(args) {
	if (typeof args !== 'object' || args === null) return { ok: false, errors: ['build_scene needs "template" or "scene"'] };
	if (typeof args.template === 'string' && args.template !== '') {
		const built = buildFromTemplate(args.template, args.params);
		if (!built.ok) return built;
		return normalizeScene(built.scene);
	}
	const sceneInput = args.scene ?? (Array.isArray(args.objects) ? args : null);
	if (sceneInput) return normalizeScene(sceneInput);
	return { ok: false, errors: ['build_scene needs "template" (+ "params") or "scene"'] };
}

/**
 * The playground brain. STATELESS by design: every call sends the same system prompt and ONE user
 * message, nothing from earlier calls and nothing from the chat history, and nothing is stored. A model
 * that kept every failed attempt in its memory would get confused quickly; this one starts clean each time.
 */
export class PlaygroundService {
	constructor({ llm }) {
		this.llm = llm;
	}

	info() {
		return {
			schemaVersion: SCENE_VERSION,
			objectTypes: OBJECT_TYPES,
			effects: Object.entries(EFFECTS).map(([name, description]) => ({ name, description })),
			limits: LIMITS,
			templates: listTemplates(),
			schemaDoc: SCHEMA_DOC,
		};
	}

	async generate(prompt, { signal } = {}) {
		const text = typeof prompt === 'string' ? prompt.replace(/\s+/g, ' ').trim() : '';
		if (text.length === 0) throw new BadPromptError('Describe what to animate, e.g. "3 red bouncing balls"');
		if (text.length > MAX_PROMPT_CHARS) throw new BadPromptError(`The description is longer than ${MAX_PROMPT_CHARS} characters`);

		const messages = [
			{ role: 'system', content: playgroundSystemPrompt() },
			{ role: 'user', content: text },
		];
		const notes = [];
		let lastErrors = [];

		for (let attempt = 1; attempt <= 2; attempt += 1) {
			let reply;
			try {
				reply = await completeChat(this.llm, { messages, tools: [BUILD_SCENE_TOOL], temperature: 0.3, signal });
			} catch (error) {
				if (signal?.aborted) throw error;
				notes.push(`The model could not be used (${error.message}); a template was chosen by keywords.`);
				break;
			}
			const call = reply.toolCalls.find((item) => item.name === BUILD_SCENE_TOOL.name);
			const args = call?.arguments ?? extractJson(reply.text);
			const resolved = resolveSceneArguments(args);
			if (resolved.ok) {
				const source = typeof args?.template === 'string' && args.template !== '' ? 'template' : 'scene';
				return { scene: resolved.scene, source, template: source === 'template' ? args.template : null, attempts: attempt, model: this.llm.name, notes };
			}
			lastErrors = resolved.errors;
			notes.push(`Attempt ${attempt} was rejected: ${resolved.errors.slice(0, 3).join(' | ')}`);
			messages.push(
				{ role: 'assistant', content: call ? '' : reply.text, toolCalls: call ? [call] : undefined },
				call
					? { role: 'tool', name: BUILD_SCENE_TOOL.name, content: `Validation failed:\n${resolved.errors.join('\n')}\nFix these and call build_scene again.` }
					: { role: 'user', content: 'You must call the tool build_scene. Do it now.' },
			);
		}

		// Fallback: never leave the user with nothing.
		const guess = guessTemplate(text);
		const built = buildFromTemplate(guess.template, guess.params);
		const normalized = normalizeScene(built.scene);
		if (!normalized.ok) throw new Error(`Fallback template is invalid: ${normalized.errors.join('; ')}`);
		notes.push(`Used the "${guess.template}" template chosen by keywords${lastErrors.length ? ' after the model output was rejected' : ''}.`);
		return { scene: normalized.scene, source: 'fallback', template: guess.template, attempts: 2, model: this.llm.name, notes };
	}
}
