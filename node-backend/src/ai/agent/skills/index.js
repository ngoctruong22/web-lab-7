import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdsSkill } from './ads.js';
import { createDocsSkill, GuideLibrary } from './docs.js';
import { createOverlaySkill, createSceneSkill } from './scene.js';
import { createStudentsSkill } from './students.js';
import { createSystemSkill } from './system.js';
import { createAppearanceSkill, createLayoutSkill } from './ui.js';

export const BUILTIN_GUIDES_DIR = dirname(fileURLToPath(import.meta.url));

/** `key: value` lines between two `---` lines; the rest is the body. No YAML library: the format is fixed and flat. */
export function parseFrontMatter(text) {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!match) return { meta: {}, body: text.trim() };
	const meta = {};
	for (const line of match[1].split(/\r?\n/)) {
		const pair = /^([a-zA-Z_-]+):\s*(.*)$/.exec(line);
		if (pair) meta[pair[1]] = pair[2].trim();
	}
	return { meta, body: match[2].trim() };
}

/**
 * Reads <skill>.md for every skill. The file name is the module name: the skill `appearance` lives in
 * appearance.md. Its summary and keywords are what gets embedded to decide whether the skill fits a request;
 * its body is the full guide shown to the model only after it picks the skill.
 */
export async function loadSkillGuides(dir = BUILTIN_GUIDES_DIR) {
	const guides = new Map();
	for (const file of (await readdir(dir)).filter((name) => name.endsWith('.md'))) {
		const { meta, body } = parseFrontMatter(await readFile(join(dir, file), 'utf8'));
		const name = meta.name ?? file.replace(/\.md$/, '');
		guides.set(name, {
			name,
			summary: meta.summary ?? '',
			keywords: meta.keywords ?? '',
			body,
			// what is embedded: short, descriptive, multilingual
			text: `${name}: ${meta.summary ?? ''}\n${meta.keywords ?? ''}`,
		});
	}
	return guides;
}

/** Every skill of the project. A new capability = a new file here + its guide .md. */
export function createSkills({ tools, rag, llm, queue, library, settings }) {
	return [
		createStudentsSkill({ tools }),
		createAdsSkill({ rag }),
		createSceneSkill(),
		createOverlaySkill(),
		createAppearanceSkill(),
		createLayoutSkill(),
		createDocsSkill({ library, outputChars: settings.agentOutputChars }),
		createSystemSkill({ llm, rag, queue }),
	];
}

export { GuideLibrary };
