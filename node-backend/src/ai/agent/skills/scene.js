import { SCHEMA_DOC } from '../../playground/prompt.js';
import { extractJson } from '../../playground/playground-service.js';
import { normalizeScene } from '../../playground/scene.js';
import { buildFromTemplate, listTemplates, TEMPLATES } from '../../playground/templates.js';
import { buildOverlayTheme } from '../../playground/themes.js';
import { CliError, extractJsonObject, parseWords } from '../cli-parser.js';
import { clip } from './common.js';

const MAX_JSON_CHARS = 24_000;

/** Pulls the scene out of `json {...} --ttl 10` however the model wrapped it; repairs JSON that was cut short. */
function readSceneArgument(rest, usage) {
	const found = extractJsonObject(rest);
	if (!found) throw new CliError('No JSON object found. Write the scene right after "json", e.g. json {"objects":[...]}', { usage });
	if (found.json.length > MAX_JSON_CHARS) throw new CliError(`The scene is too long (${found.json.length} characters, limit ${MAX_JSON_CHARS}). Use fewer objects.`, { usage });
	let parsed;
	try {
		parsed = JSON.parse(found.json);
	} catch (error) {
		parsed = found.truncated ? extractJson(found.json) : null;
		if (!parsed) {
			throw new CliError(`The scene is not valid JSON (${error.message}). ${found.truncated ? 'It looks cut off: write fewer objects.' : 'Check commas and quotes.'}`, { usage });
		}
	}
	return { scene: parsed, truncated: found.truncated, flags: parseWords(found.after.replace(/['"`]/g, ' ').trim().split(/\s+/).filter(Boolean), { flags: { ttl: 'number' }, usage }).flags };
}

/**
 * Validates a scene. When the model's JSON was cut off (it ran out of tokens) the last object is usually
 * half written: if that object is the only problem it is dropped, so the rest of the scene still plays.
 */
function validate(scene, truncated, check = normalizeScene) {
	let result = check(scene);
	const last = (scene.objects?.length ?? 0) - 1;
	if (!result.ok && truncated && last > 0 && result.errors.every((error) => error.startsWith(`objects[${last}]`))) {
		result = check({ ...scene, objects: scene.objects.slice(0, last) });
		if (result.ok) result.dropped = 1;
	}
	return result;
}

function rejected(errors) {
	return new CliError(`Scene rejected:\n${errors.join('\n')}\nFix exactly these problems and run the command again.`);
}

const paramHelp = (template) => Object.entries(template.params)
	.map(([name, spec]) => `--${name} <${spec.type === 'int' || spec.type === 'number' ? `${spec.min}-${spec.max}` : spec.type}>=${spec.default}`)
	.join(' ');

export function createSceneSkill() {
	return {
		name: 'scene',
		commands: [
			{
				name: 'list',
				usage: 'scene list',
				run: () => listTemplates().map((template) => `${template.id}: ${clip(template.description, 90)}${paramHelp(template) ? ` | ${paramHelp(template)}` : ''}`).join('\n'),
			},
			{
				name: 'template',
				usage: 'scene template <id> [--<param> <value> ...]   (params: see `scene list`)',
				anyFlag: true,
				min: 1,
				run({ positional, flags }) {
					const id = positional[0];
					if (!Object.hasOwn(TEMPLATES, id)) throw new CliError(`Unknown template "${clip(id, 30)}". Templates: ${Object.keys(TEMPLATES).join(', ')}`);
					const unknown = Object.keys(flags).filter((name) => !Object.hasOwn(TEMPLATES[id].params, name));
					if (unknown.length > 0) throw new CliError(`Template ${id} has no param ${unknown.map((name) => `--${name}`).join(', ')}. Params: ${paramHelp(TEMPLATES[id]) || 'none'}`);
					const built = buildFromTemplate(id, flags);
					const result = built.ok ? normalizeScene(built.scene) : built;
					if (!result.ok) throw rejected(result.errors);
					return {
						text: `Scene "${result.scene.title}" (template ${id}, ${result.scene.objects.length} objects) is now playing on the Playground page.`,
						effects: [{ type: 'playground', overlay: false, scene: result.scene, source: 'template', template: id, notes: [] }],
					};
				},
			},
			{
				name: 'json',
				usage: 'scene json {<Scene JSON>}',
				raw: true,
				run({ rest }) {
					const { scene, truncated } = readSceneArgument(rest, this.usage);
					const result = validate(scene, truncated);
					if (!result.ok) throw rejected(result.errors);
					return {
						text: `Scene "${result.scene.title}" (${result.scene.objects.length} objects${result.dropped ? '; your JSON was cut off, the unfinished last object was dropped' : ''}) is now playing on the Playground page.`,
						effects: [{ type: 'playground', overlay: false, scene: result.scene, source: 'scene', template: null, notes: [] }],
					};
				},
			},
			{
				name: 'schema',
				usage: 'scene schema',
				run: () => SCHEMA_DOC,
			},
		],
	};
}

export function createOverlaySkill() {
	return {
		name: 'overlay',
		commands: [
			{
				name: 'json',
				usage: 'overlay json {<Scene JSON on a 1000x1000 stage>} [--ttl SECONDS]',
				raw: true,
				run({ rest }) {
					const { scene, flags, truncated } = readSceneArgument(rest, this.usage);
					const seconds = Math.min(Math.max(flags.ttl ?? (scene.ttlMs ? scene.ttlMs / 1000 : 15), 1), 600);
					const checked = validate({ ...scene, stage: { width: 1000, height: 1000 }, ttlMs: seconds * 1000 }, truncated);
					if (!checked.ok) throw rejected(checked.errors);
					const wrapped = buildOverlayTheme('', checked.scene);
					return {
						text: `Overlay "${wrapped.scene.title}" (${wrapped.scene.objects.length} objects${checked.dropped ? '; your JSON was cut off, the unfinished last object was dropped' : ''}) is now over the whole screen for ${seconds} s. \`overlay off\` removes it.`,
						effects: [{ type: 'playground', overlay: true, scene: wrapped.scene, source: 'scene', template: null, notes: [] }],
					};
				},
			},
			{
				name: 'off',
				usage: 'overlay off',
				run: () => ({ text: 'The overlay is removed.', effects: [{ type: 'theme.clear' }] }),
			},
		],
	};
}
