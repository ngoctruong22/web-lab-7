import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { CliError } from '../cli-parser.js';
import { SemanticIndex } from '../semantic-index.js';
import { clip, oneLine } from './common.js';

const EXTENSIONS = new Set(['.md', '.txt', '.guide']);
const MAX_DEPTH = 3;

/** Strips the front matter block of a skill guide. */
const stripFrontMatter = (text) => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');

/** Markdown -> sections (a heading and what follows it), split into pieces that fit an embedding and a prompt. */
export function chunkMarkdown(name, text, maxChars = 800) {
	const sections = [];
	let current = { title: name, level: 0, lines: [] };
	let inFence = false;
	for (const line of stripFrontMatter(text).split(/\r?\n/)) {
		if (/^\s*```/.test(line)) inFence = !inFence;
		const heading = inFence ? null : /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
		if (heading) {
			sections.push(current);
			current = { title: heading[2], level: heading[1].length, lines: [] };
		} else current.lines.push(line);
	}
	sections.push(current);

	const items = [];
	for (const section of sections) {
		const body = section.lines.join('\n').trim();
		if (body === '') continue;
		const pieces = [];
		let buffer = '';
		for (const paragraph of body.split(/\n{2,}/)) {
			if (buffer !== '' && buffer.length + paragraph.length + 2 > maxChars) {
				pieces.push(buffer);
				buffer = '';
			}
			buffer += (buffer === '' ? '' : '\n\n') + paragraph;
		}
		if (buffer !== '') pieces.push(buffer);
		for (const piece of pieces) {
			items.push({ id: `${name}#${items.length}`, file: name, section: section.title, level: section.level, body: piece, text: `${name} § ${section.title}\n${piece}` });
		}
	}
	return { items, sections };
}

async function walk(dir, depth, found, limit) {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (found.length >= limit || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
		const path = join(dir, entry.name);
		if (entry.isSymbolicLink()) continue; // never follow links out of the guide folder
		if (entry.isDirectory()) {
			if (depth < MAX_DEPTH) await walk(path, depth + 1, found, limit);
		} else if (entry.isFile() && EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf('.')).toLowerCase())) {
			found.push(path);
		}
	}
}

/**
 * Read-only access to the guides (markdown / text files). Files are found by scanning the configured
 * folders; only files from that listing can be read, so a model cannot ask for an arbitrary path.
 * The text is cut into sections and indexed (semantic when embeddings are up, by words otherwise).
 */
export class GuideLibrary {
	constructor({ roots, embedder, cacheFile, maxFiles = 300, maxBytes = 512 * 1024, refreshMs = 300_000 }) {
		this.roots = roots;
		this.maxFiles = maxFiles;
		this.maxBytes = maxBytes;
		this.refreshMs = refreshMs;
		this.index = new SemanticIndex({ embedder, cacheFile });
		this.files = new Map();
		this.loadedAt = 0;
		this.loading = null;
	}

	async ensureLoaded() {
		if (this.files.size > 0 && Date.now() - this.loadedAt < this.refreshMs) return;
		this.loading ??= this.#load().finally(() => {
			this.loading = null;
		});
		await this.loading;
	}

	async #load() {
		const files = new Map();
		const items = [];
		for (const { dir, prefix } of this.roots) {
			const paths = [];
			await walk(dir, 0, paths, this.maxFiles);
			for (const path of paths) {
				if (files.size >= this.maxFiles) break;
				try {
					const info = await lstat(path);
					if (!info.isFile() || info.size > this.maxBytes) continue;
					const name = (prefix ? `${prefix}/` : '') + relative(dir, path).split('\\').join('/');
					const text = await readFile(path, 'utf8');
					const { items: chunks, sections } = chunkMarkdown(name, text);
					files.set(name, { name, text: stripFrontMatter(text), sections });
					items.push(...chunks);
				} catch {
					// unreadable file: skip
				}
			}
		}
		this.files = files;
		this.index.setItems(items);
		this.loadedAt = Date.now();
	}

	listNames() {
		return [...this.files.keys()];
	}

	find(name) {
		const wanted = name.toLowerCase().replace(/^\.?\//, '');
		return this.files.get(name)
			?? [...this.files.values()].find((file) => file.name.toLowerCase() === wanted)
			?? [...this.files.values()].filter((file) => file.name.toLowerCase().endsWith(`/${wanted}`) || file.name.toLowerCase() === wanted).at(0)
			?? null;
	}

	async search(query, options) {
		await this.ensureLoaded();
		return this.index.search(query, options);
	}
}

export function createDocsSkill({ library, outputChars }) {
	return {
		name: 'docs',
		commands: [
			{
				name: 'search',
				usage: 'docs search <question or words> [--limit N<=8]',
				flags: { limit: 'int' },
				min: 1,
				async run({ positional, flags }, ctx) {
					const hits = await library.search(positional.join(' '), { limit: Math.min(Math.max(flags.limit ?? 4, 1), 8), signal: ctx.signal });
					if (hits.length === 0) return 'Nothing found in the guides. Try other words, or `docs list`.';
					const lines = hits.map((hit, index) => `${index + 1}. ${hit.item.file} § ${hit.item.section}: ${clip(oneLine(hit.item.body), 260)}`);
					return `${lines.join('\n')}\nMore: docs read <file> --section "<section>"`;
				},
			},
			{
				name: 'read',
				usage: 'docs read <file> [--section TITLE] [--offset N]',
				flags: { section: 'string', offset: 'int' },
				min: 1,
				async run({ positional, flags }) {
					await library.ensureLoaded();
					const file = library.find(positional[0]);
					if (!file) {
						const close = library.listNames().filter((name) => name.toLowerCase().includes(positional[0].toLowerCase())).slice(0, 5);
						throw new CliError(`No guide "${clip(positional[0], 60)}".${close.length > 0 ? ` Did you mean: ${close.join(', ')}?` : ' Run `docs list`.'}`);
					}
					let text = file.text;
					if (flags.section) {
						const wanted = flags.section.toLowerCase();
						const start = file.sections.findIndex((section) => section.title.toLowerCase().includes(wanted));
						if (start === -1) throw new CliError(`No section "${clip(flags.section, 60)}" in ${file.name}. Sections: ${file.sections.map((section) => section.title).filter(Boolean).slice(0, 12).join(' | ')}`);
						const level = file.sections[start].level;
						const picked = [file.sections[start]];
						for (let i = start + 1; i < file.sections.length && file.sections[i].level > level; i += 1) picked.push(file.sections[i]);
						text = picked.map((section) => `${section.level > 0 ? `${'#'.repeat(section.level)} ${section.title}\n` : ''}${section.lines.join('\n')}`).join('\n').trim();
					}
					const offset = flags.offset ?? 0;
					const slice = text.slice(offset, offset + outputChars);
					const next = offset + slice.length;
					return `${file.name}${flags.section ? ` § ${flags.section}` : ''} [${offset}-${next} of ${text.length}]\n${slice}${next < text.length ? `\n…continue with --offset ${next}` : ''}`;
				},
			},
			{
				name: 'list',
				usage: 'docs list',
				async run() {
					await library.ensureLoaded();
					const names = library.listNames();
					return names.length > 0 ? `${names.length} guides:\n${names.join('\n')}` : 'No guides are available.';
				},
			},
		],
	};
}
