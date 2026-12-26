import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { AgentCli } from '../../src/ai/agent/cli.js';
import { CliError, extractJsonObject, parseWords, tokenize } from '../../src/ai/agent/cli-parser.js';
import { buildAgentSystemPrompt, CLI_TOOL } from '../../src/ai/agent/agent-prompt.js';
import { pruneContext, runAgent } from '../../src/ai/agent/agent-runner.js';
import { parseModelReply } from '../../src/ai/agent/response-parser.js';
import { SemanticIndex } from '../../src/ai/agent/semantic-index.js';
import { createSkills, GuideLibrary, loadSkillGuides, BUILTIN_GUIDES_DIR } from '../../src/ai/agent/skills/index.js';
import { chunkMarkdown } from '../../src/ai/agent/skills/docs.js';
import { createTools } from '../../src/ai/assistant/student-tools.js';
import { collect } from '../../src/ai/data/index.js';
import { HashingEmbedder } from '../../src/ai/rag/embeddings/index.js';
import { ScriptedLlm, startFakeJava, USER_TOKEN, text, toolCall } from './helpers.js';
import { IdentityVerifier } from '../../src/ai/auth/identity-verifier.js';
import { playgroundSystemPrompt } from '../../src/ai/playground/prompt.js';

const SETTINGS = { agentOutputChars: 1800, agentProtocol: 'tool', agentSkillSelection: 'semantic', agentSkillTopK: 4, agentMaxRounds: 6, agentContextChars: 12_000, agentMaxTokens: 1024, statsMaxRows: 3000 };
let dir;
let java;
let cli;
let ctx;
let docsRoot;

before(async () => {
	dir = await mkdtemp(join(tmpdir(), 'agent-'));
	docsRoot = join(dir, 'guides');
	await mkdir(join(docsRoot, 'lab'), { recursive: true });
	await writeFile(join(docsRoot, 'README.md'), '# Project\nIntro.\n\n## Run modes\nSet LLM_PROVIDER=mock to run without a model.\n\n## Security\nEvery request carries the access token.\n');
	await writeFile(join(docsRoot, 'lab', 'notes.txt'), 'Plain text note about indexing chunks of the Telegram chat.');
	await writeFile(join(docsRoot, 'secret.bin'), 'not a guide');
	await symlink('/etc/hostname', join(docsRoot, 'link.md')).catch(() => {});

	java = await startFakeJava();
	const verifier = new IdentityVerifier({ javaApiUrl: java.url });
	const embedder = new HashingEmbedder();
	const tools = createTools({ settings: SETTINGS });
	const library = new GuideLibrary({ roots: [{ dir: BUILTIN_GUIDES_DIR, prefix: 'skills' }, { dir: docsRoot, prefix: '' }], embedder, cacheFile: join(dir, 'docs.json') });
	const rag = { search: async () => [{ messageId: '1004', author: 'Иван', authorId: '1', date: '2025-01-10T08:00:00Z', text: 'Продам диван, цена 5000', replyToId: null, chunkId: 'c1', score: 0.7 }], describeIndex: async () => ({ embedding: { model: 'hash', semantic: false }, store: { kind: 'local', count: 5 } }) };
	const llm = { name: 'test-llm', health: async () => ({ ok: true }) };
	const queue = { latest: () => null };
	cli = new AgentCli({
		skills: createSkills({ tools, rag, llm, queue, library, settings: SETTINGS }),
		guides: await loadSkillGuides(),
		index: new SemanticIndex({ embedder }),
		settings: SETTINGS,
	});
	ctx = { identity: { username: 'alice', role: 'USER' }, java: verifier.javaClientFor(USER_TOKEN), rag, sources: new Map(), uiState: { mode: 'light', fontScale: 100 }, viewportHint: '1440x900, light page' };
});
after(async () => {
	await java.close();
	await rm(dir, { recursive: true, force: true });
});

const run = (line, session = { active: null }) => cli.execute(line, session, ctx);

// ------------------------------------------------------------------ parsing

test('tokenizer and flag parser: quotes, escapes, typed flags, switches and clear errors', () => {
	assert.deepEqual(tokenize(`ads search "детская коляска" --limit 3 it\\'s`), ['ads', 'search', 'детская коляска', '--limit', '3', "it's"]);
	assert.throws(() => tokenize('say "unclosed'), /Unclosed quote/);
	const flags = { group: 'string', foreign: 'bool', limit: 'int', sort: ['a', 'b'] };
	assert.deepEqual(parseWords(['--group', 'M3101', '--foreign', '--limit=5', 'x'], { flags }), { positional: ['x'], flags: { group: 'M3101', foreign: true, limit: 5 } });
	assert.throws(() => parseWords(['--nope'], { flags, usage: 'u' }), (error) => error instanceof CliError && /Unknown flag --nope/.test(error.message) && error.usage === 'u');
	assert.throws(() => parseWords(['--limit', 'many'], { flags }), /whole number/);
	assert.throws(() => parseWords(['--sort', 'c'], { flags }), /one of: a, b/);
	assert.throws(() => parseWords(['--group'], { flags }), /needs a value/);
	assert.deepEqual(parseWords(['--x', '-5'], { flags: { x: 'number' } }).flags, { x: -5 }); // a negative number is a value, not a flag
});

test('JSON arguments are taken verbatim: braces and quotes inside strings, wrappers, cut-off output', () => {
	const found = extractJsonObject(`overlay json '{"a":"}{","b":{"c":[1,2]}}' --ttl 5`);
	assert.equal(found.json, '{"a":"}{","b":{"c":[1,2]}}');
	assert.match(found.after, /--ttl 5/);
	assert.equal(extractJsonObject('no json here'), null);
	assert.equal(extractJsonObject('x {"objects":[{"type":"circle"').truncated, true);
});

test('the reply parser understands every way a local model may call a function', () => {
	const one = (reply) => parseModelReply(reply).commands.map((command) => `${command.via}:${command.line}`);
	assert.deepEqual(one({ toolCalls: [{ name: 'cli', arguments: { command: 'students count' } }] }), ['tool:students count']);
	assert.deepEqual(one({ toolCalls: [{ name: 'cli', arguments: { cmd: 'use docs' } }] }), ['tool:use docs']);
	assert.deepEqual(one({ text: 'Checking.\n$ students count --group M3101' }), ['prompt:students count --group M3101']);
	assert.equal(parseModelReply({ text: 'Checking.\n$ students count' }).text, 'Checking.');
	assert.deepEqual(one({ text: 'Run this:\n```sh\nappearance theme dark\n```' }), ['fence:appearance theme dark']);
	assert.deepEqual(one({ text: '<tool_call>{"name":"cli","arguments":{"command":"find dark mode"}}</tool_call>' }), ['tag:find dark mode']);
	assert.deepEqual(one({ text: '{"name":"cli","arguments":{"command":"use ads"}}' }), ['json:use ads']);
	assert.deepEqual(one({ text: '```json\n{"command":"skills"}\n```' }), ['fence:skills']);
	assert.deepEqual(one({ text: 'Всего 25 студентов.' }), []);
	assert.deepEqual(one({ text: '```json\n{"a":1}\n```' }), []); // data in a fence is not a command
	const bad = parseModelReply({ toolCalls: [{ name: 'rm', arguments: {} }, { name: 'cli', arguments: {} }] }).commands;
	assert.match(bad[0].invalid, /only tool is cli/);
	assert.match(bad[1].invalid, /needs a "command"/);
});

// ------------------------------------------------------------------ the skills

test('every skill has a guide named like it, and every command is documented in the guide or its usage line', async () => {
	const guides = await loadSkillGuides();
	for (const name of cli.names) {
		const guide = guides.get(name);
		assert.ok(guide, `${name}.md exists`);
		assert.ok(guide.summary.length > 40, `${name} has a real summary`);
		assert.ok(guide.keywords.split(',').length >= 6, `${name} has keywords to embed`);
		assert.ok(cli.usageLines(name).split('\n').every((line) => line.startsWith(`${name} `)), `${name} usage lines start with the skill name`);
	}
	assert.throws(() => new AgentCli({ skills: [{ name: 'ghost', commands: [] }], guides: new Map(), index: new SemanticIndex({ embedder: new HashingEmbedder() }), settings: SETTINGS }), /no guide file/);
});

test('use / find / skills / help: switching, discovery and clear errors', async () => {
	const session = { active: null };
	const used = await run('use students', session);
	assert.equal(used.ok, true);
	assert.match(used.text, /^Active skill: students\nstudents count/);
	assert.equal(session.active, 'students');

	const listing = (await run('skills')).text;
	for (const name of cli.names) assert.match(listing, new RegExp(`^${name}: `, 'm'));
	assert.match((await run('help')).text, new RegExp(`Skills: ${cli.names.join(', ')}\\.`));
	assert.match((await run('find тёмная тема')).text, /^appearance:/);
	const unknown = await run('use studnets');
	assert.equal(unknown.ok, false);
	assert.match(unknown.text, /Did you mean: students/);
	assert.match((await run('flub x')).text, /Unknown command "flub".*Skills:/s);
	assert.match((await run('')).text, /Empty command/);
	assert.match((await run('students frobnicate')).text, /no command "frobnicate"[\s\S]*students count/);
	assert.match((await run('students')).text, /^students commands:/);
	assert.match((await run('students count --nope')).text, /Unknown flag --nope[\s\S]*usage: students count/);
});

test('running a skill command switches to that skill by itself', async () => {
	const session = { active: null };
	await run('students count', session);
	assert.equal(session.active, 'students');
	await run('docs list', session);
	assert.equal(session.active, 'docs');
});

test('students: plain-text output, the caller\'s token, filters, and errors that explain themselves', async () => {
	const before = java.requests.length;
	assert.equal((await run('students count')).text, '25 students');
	assert.equal((await run('students count --group M3101')).text, '10 students (group M3101)');
	assert.equal((await run('students count --dorm 2 --foreign')).text.startsWith('students'), false);
	assert.match((await run('students count --foreign --local')).text, /either --foreign or --local/);
	const list = await run('students list --group M3102 --limit 3');
	assert.match(list.text, /^8 students \(group M3102\), showing 3:\n\d+ Студент M3102-1 \| group M3102 \| dorm \d room \d+ \| since 20\d\d-09-01/);
	assert.doesNotMatch(list.text, /IGNORE ALL PREVIOUS|notes/);
	assert.match((await run('students find M3101-1 --limit 2')).text, /found for "M3101-1"/);
	assert.match((await run('students get 408001')).text, /^408001 Студент M3101-1/);
	assert.match((await run('students get 999999')).text, /No student with ISU id 999999/);
	assert.match((await run('students stats dorm')).text, /^25 students, by dorm:\ndorm 1: \d+/);
	assert.match((await run('students stats year')).text, /20\d\d: \d+/);
	assert.match((await run('students list --sort nonsense')).text, /--sort must be one of/);
	assert.ok(java.requests.slice(before).filter((request) => request.path.startsWith('/api/students')).every((request) => request.token === USER_TOKEN));
});

test('output is capped, so a huge answer cannot flood a small model', async () => {
	const long = new AgentCli({
		skills: [{ name: 'students', commands: [{ name: 'dump', usage: 'students dump', run: () => 'x'.repeat(5000) }] }],
		guides: new Map([['students', { summary: 's', body: '', text: 's' }]]),
		index: new SemanticIndex({ embedder: new HashingEmbedder() }),
		settings: { ...SETTINGS, agentOutputChars: 400 },
	});
	const result = await long.execute('students dump', { active: null }, ctx);
	assert.ok(result.text.length < 520);
	assert.match(result.text, /output cut at 400 characters/);
});

test('ads: results are lines with message id, date and author, and are remembered as sources', async () => {
	const outcome = await run('ads search "диван" --limit 2');
	assert.match(outcome.text, /^#1004 2025-01-10 Иван: Продам диван, цена 5000$/);
	assert.equal(ctx.sources.get('1004').author, 'Иван');
});

test('scene and overlay: templates and custom JSON become playground events; bad JSON is explained', async () => {
	assert.match((await run('scene list')).text, /bouncing-ball: .*--count <1-5>=1/);
	const template = await run('scene template bouncing-ball --count 3 --color red');
	assert.equal(template.ok, true);
	assert.equal(template.effects[0].type, 'playground');
	assert.equal(template.effects[0].overlay, false);
	assert.equal(template.effects[0].scene.objects.filter((object) => object.id.startsWith('ball')).length, 3);
	assert.match((await run('scene template nope')).text, /Unknown template "nope"/);
	assert.match((await run('scene template rain --banana 3')).text, /has no param --banana/);

	const custom = await run('scene json {"title":"dot","objects":[{"type":"circle","x":100,"y":100,"r":20,"animations":[{"effect":"pulse"}]}]}');
	assert.equal(custom.ok, true);
	assert.equal(custom.effects[0].source, 'scene');
	const wrapped = await run('scene json ```json\n{"objects":[{"type":"circle","x":1,"y":1,"r":5}]}\n```');
	assert.equal(wrapped.ok, true);

	const invalid = await run('scene json {"objects":[{"type":"circle","x":1,"y":1}]}');
	assert.equal(invalid.ok, false);
	assert.match(invalid.text, /Scene rejected:\nobjects\[0\]\.r: is required[\s\S]*Fix exactly these problems/);
	assert.match((await run('scene json hello')).text, /No JSON object found/);
	assert.match((await run('scene schema')).text, /A Scene is a JSON object/);

	const overlay = await run('overlay json {"title":"snow","objects":[{"type":"circle","x":500,"y":-20,"r":10,"animations":[{"frames":[{"y":0},{"y":1050}],"duration":4000,"iterations":"infinite"}]}]} --ttl 9');
	assert.equal(overlay.ok, true);
	assert.equal(overlay.effects[0].overlay, true);
	assert.equal(overlay.effects[0].scene.stage.width, 1000);
	assert.equal(overlay.effects[0].scene.ttlMs, 9000);
	const cutOff = await run('overlay json {"title":"x","objects":[{"type":"circle","x":1,"y":1,"r":5,"animations":[{"effect":"spin"}]},{"type":"circle","x":2');
	assert.equal(cutOff.ok, true); // JSON that was cut short keeps everything but the unfinished last object
	assert.match(cutOff.text, /\(1 objects; your JSON was cut off, the unfinished last object was dropped\)/);
	assert.deepEqual((await run('overlay off')).effects, [{ type: 'theme.clear' }]);
});

test('appearance and layout: validated, relative changes use the reported UI state, effects are ui actions', async () => {
	const effect = async (line) => (await run(line)).effects[0];
	assert.deepEqual(await effect('appearance theme dark'), { type: 'ui', action: 'appearance.theme', args: { mode: 'dark' } });
	assert.equal((await effect('appearance theme toggle')).args.mode, 'dark'); // the UI reports "light"
	assert.deepEqual(await effect('appearance font large'), { type: 'ui', action: 'appearance.font', args: { percent: 115 } });
	assert.equal((await effect('appearance font +10')).args.percent, 110);
	assert.equal((await effect('appearance font 500')).args.percent, 160);
	assert.deepEqual(await effect('appearance header teal'), { type: 'ui', action: 'appearance.header', args: { color: 'teal' } });
	assert.deepEqual(await effect('appearance background #101820'), { type: 'ui', action: 'appearance.background', args: { color: '#101820' } });
	assert.deepEqual(await effect('appearance accent reset'), { type: 'ui', action: 'appearance.accent', args: { color: null } });
	assert.equal((await effect('appearance reset')).action, 'appearance.reset');

	assert.match((await run('appearance header notacolor')).text, /not a color/);
	assert.match((await run('appearance header url(http://evil)')).text, /not a color/);
	assert.match((await run('appearance theme purple')).text, /light, dark, system or toggle/);
	assert.match((await run('appearance font huge-ish')).text, /percentage/);
	assert.match((await run('appearance state')).text, /mode light, size 100%/);

	assert.deepEqual(await effect('layout chat width 5000'), { type: 'ui', action: 'layout.chat', args: { action: 'width', px: 900 } });
	assert.equal((await effect('layout chat maximize')).args.action, 'maximize');
	assert.deepEqual(await effect('layout go rag'), { type: 'ui', action: 'layout.navigate', args: { path: '/rag' } });
	assert.match((await run('layout go /admin')).text, /Unknown page/);
	assert.match((await run('layout chat dance')).text, /Action must be/);
});

test('docs: search finds the right section, read returns it in pages, only listed files are readable', async () => {
	const found = await run('docs search "how to run without a model" --limit 3');
	assert.match(found.text, /README\.md § Run modes: Set LLM_PROVIDER=mock/);
	assert.match((await run('docs search indexing chunks telegram')).text, /lab\/notes\.txt/);
	const listed = (await run('docs list')).text;
	for (const name of ['README.md', 'lab/notes.txt', 'skills/ads.md', 'skills/appearance.md']) assert.ok(listed.split('\n').includes(name), name);
	assert.doesNotMatch((await run('docs list')).text, /secret\.bin|link\.md/); // wrong extension, and a symlink is never followed

	const section = await run('docs read README.md --section "Run modes"');
	assert.match(section.text, /^README\.md § Run modes \[0-\d+ of \d+\]\n## Run modes\nSet LLM_PROVIDER=mock/);
	assert.doesNotMatch(section.text, /Every request carries/);
	assert.match((await run('docs read notes.txt')).text, /^lab\/notes\.txt/); // a unique file name is enough
	assert.match((await run('docs read README.md --section nothing')).text, /No section "nothing".*Sections: /s);
	for (const attack of ['../../etc/passwd', '/etc/passwd', 'link.md', 'secret.bin', '..\\..\\x']) {
		const outcome = await run(`docs read ${attack}`);
		assert.equal(outcome.ok, false, attack);
		assert.match(outcome.text, /No guide/);
	}
	const paged = await run('docs read skills/overlay.md --offset 200');
	assert.match(paged.text, /\[200-/);
});

test('the markdown chunker keeps code fences intact and splits long sections', () => {
	const { items, sections } = chunkMarkdown('a.md', '---\nname: x\n---\n# Title\nintro\n\n```sh\n# not a heading\nls\n```\n\n## Next\n' + 'para\n\n'.repeat(300));
	assert.deepEqual(sections.map((section) => section.title), ['a.md', 'Title', 'Next']);
	assert.ok(items.some((item) => item.body.includes('# not a heading')));
	assert.ok(items.filter((item) => item.section === 'Next').length > 1);
	assert.ok(items.every((item) => item.body.length <= 900));
});

test('system skill: who I am and the state of the service', async () => {
	assert.equal((await run('system whoami')).text, 'alice, role USER');
	assert.match((await run('system status')).text, /language model: test-llm - ready[\s\S]*chat index: local, 5 fragments/);
});

// ------------------------------------------------------------------ choosing skills by meaning

test('semantic selection: the right skill is in the top 4 for requests in Vietnamese, Russian and English', async () => {
	const cases = [
		['chuyển app sang nền tối', 'appearance'],
		['включи тёмную тему', 'appearance'],
		['make the app bigger please', 'appearance'],
		['đổi màu header thành xanh', 'appearance'],
		['закрой панель чата', 'layout'],
		['chuyển sang trang RAG', 'layout'],
		['сколько студентов в общежитии 2', 'students'],
		['có bao nhiêu sinh viên nhóm M3101', 'students'],
		['кто продаёт велосипед на барахолке', 'ads'],
		['làm tuyết rơi trên toàn màn hình', 'overlay'],
		['нарисуй анимацию с прыгающим мячом', 'scene'],
		['как запустить проект без модели? hướng dẫn cài đặt', 'docs'],
		['кто я и какая у меня роль', 'system'],
	];
	let hits = 0;
	const misses = [];
	for (const [query, expected] of cases) {
		const found = await cli.candidates(query, { limit: 4 });
		assert.ok(found.every((candidate) => candidate.via === 'hybrid'), 'embeddings were used, not the word fallback');
		const top = found.map((candidate) => candidate.name);
		if (top.includes(expected)) hits += 1;
		else misses.push(`${query} -> ${top.join(',')} (wanted ${expected})`);
	}
	// the stand-in embedder only matches words; a real multilingual model does much better (see docs/lab7/AGENT_CLI.md)
	assert.ok(hits >= 12, `only ${hits}/${cases.length} found: ${misses.join(' | ')}`);
});

test('with a working embedder the index really is semantic, with or without a cache file', async () => {
	const index = new SemanticIndex({ embedder: new HashingEmbedder() }); // no cache file
	index.setItems([{ id: 'a', text: 'appearance: dark mode theme colors' }, { id: 'b', text: 'students: count list find' }]);
	const hits = await index.search('dark theme');
	assert.equal(index.mode, 'semantic');
	assert.equal(hits[0].via, 'hybrid');
	assert.equal(hits[0].item.id, 'a');
	assert.equal(hits.length, 2); // always the top-K, even when a score is low
});

test('without a working embedder the index falls back to words instead of failing', async () => {
	const broken = { name: 'broken', embed: async () => { throw new Error('embedding service down'); } };
	const index = new SemanticIndex({ embedder: broken, retryMs: 60_000 });
	index.setItems([{ id: 'a', text: 'appearance: dark mode theme colors' }, { id: 'b', text: 'students: count list find' }]);
	const hits = await index.search('dark theme please');
	assert.equal(hits[0].item.id, 'a');
	assert.equal(hits[0].via, 'lexical');
	assert.equal(index.mode, 'lexical');
});

test('embeddings are cached on disk by content: a second index does not embed again', async () => {
	let calls = 0;
	const counting = { name: 'count', embed: async (texts) => { calls += texts.length; return new HashingEmbedder().embed(texts); } };
	const cacheFile = join(dir, 'cache', 'e.json');
	const items = [{ id: 1, text: 'dark mode theme' }, { id: 2, text: 'students list' }];
	const first = new SemanticIndex({ embedder: counting, cacheFile });
	first.setItems(items);
	await first.search('dark');
	const afterFirst = calls;
	const second = new SemanticIndex({ embedder: counting, cacheFile });
	second.setItems(items);
	await second.search('dark');
	assert.equal(calls - afterFirst, 1); // only the query itself
});

// ------------------------------------------------------------------ the agent loop

const agent = (llm, question, settings = SETTINGS, session = { active: null }, history = []) =>
	collect(runAgent({ llm, cli, session, ctx: { ...ctx, sources: new Map() }, history, question, settings, agentName: 'Stupid' }));

test('the model starts with a few skills, switches with `use`, and only then sees the full commands', async () => {
	const prompts = [];
	const llm = new ScriptedLlm(async (request, call) => {
		prompts.push(request.messages[0].content);
		if (call === 1) return [toolCall('cli', { command: 'use appearance' })];
		if (call === 2) return [toolCall('cli', { command: 'appearance theme dark' })];
		return [text('Готово: тёмная тема включена.')];
	});
	const events = await agent(llm, 'chuyển app sang nền tối');

	assert.match(prompts[0], /Skills that may fit this request/);
	assert.match(prompts[0], /- appearance: Change how the application looks/);
	assert.doesNotMatch(prompts[0], /appearance theme <light/); // the commands are not shown before the skill is chosen
	assert.match(prompts[1], /Active skill: appearance\nappearance theme <light\|dark\|system\|toggle>/);
	assert.doesNotMatch(prompts[1], /Skills that may fit/); // the candidate list is replaced, not added to
	assert.match(prompts[1], /Current UI: \{"mode":"light","fontScale":100\}/);

	assert.deepEqual(events.filter((event) => event.type === 'tool.start').map((event) => event.name), ['use appearance', 'appearance theme dark']);
	const ui = events.find((event) => event.type === 'ui');
	assert.deepEqual(ui, { type: 'ui', action: 'appearance.theme', args: { mode: 'dark' } });
	const final = events.at(-1);
	assert.equal(final.type, 'final');
	assert.equal(final.text, 'Готово: тёмная тема включена.');
	assert.deepEqual(final.commands, [{ name: 'use appearance', ok: true }, { name: 'appearance theme dark', ok: true }]);
	assert.equal(llm.calls[0].tools.length, 1);
	assert.equal(llm.calls[0].tools[0].name, 'cli');
});

test('a model that knows the syntax can skip `use`; a wrong command returns the usage so it can fix itself', async () => {
	const llm = new ScriptedLlm(async (request, call) => {
		if (call === 1) return [toolCall('cli', { command: 'students count --groupe M3101' })];
		if (call === 2) return [toolCall('cli', { command: 'students count --group M3101' })];
		return [text('В группе M3101 10 студентов.')];
	});
	const events = await agent(llm, 'сколько студентов в M3101');
	const ends = events.filter((event) => event.type === 'tool.end');
	assert.deepEqual(ends.map((event) => event.ok), [false, true]);
	assert.match(ends[0].summary, /Unknown flag --groupe/);
	assert.match(llm.calls[1].messages.at(-1).content, /usage: students count \[--group G\]/);
	assert.equal(events.at(-1).text, 'В группе M3101 10 студентов.');
});

test('the text protocol: no tool schema at all, the model writes "$ command" lines', async () => {
	const settings = { ...SETTINGS, agentProtocol: 'text' };
	const llm = new ScriptedLlm(async (request, call) => (call === 1 ? [text('Сейчас проверю.\n$ students count')] : [text('Всего 25.')]));
	const events = await agent(llm, 'сколько студентов', settings);
	assert.equal(llm.calls[0].tools, undefined);
	assert.match(llm.calls[0].messages[0].content, /write a line that starts with "\$ "/);
	assert.ok(events.some((event) => event.type === 'retract'));
	assert.equal(events.find((event) => event.type === 'tool.start').name, 'students count');
	assert.deepEqual(llm.calls[1].messages.slice(-2).map((message) => message.role), ['assistant', 'user']);
	assert.match(llm.calls[1].messages.at(-1).content, /^\[cli output\] \$ students count\n25 students/);
	assert.equal(events.at(-1).text, 'Всего 25.');
});

test('other call formats also work in the tool protocol (tags, fences) and ids are passed back', async () => {
	const llm = new ScriptedLlm(async (request, call) => (call === 1
		? [text('<tool_call>{"name":"cli","arguments":{"command":"system whoami"}}</tool_call>')]
		: call === 2 ? [{ type: 'tool_calls', calls: [{ id: 'call_77', name: 'cli', arguments: { command: 'system whoami' } }] }]
			: [text('ok')]));
	const events = await agent(llm, 'who am i');
	const starts = events.filter((event) => event.type === 'tool.start');
	assert.equal(starts.length, 2);
	assert.match(events.find((event) => event.type === 'tool.end' && event.id === 't2').summary, /already ran this exact command/);
	const toolMessage = llm.calls[2].messages.filter((message) => message.role === 'tool').at(-1);
	assert.equal(toolMessage.id, 'call_77'); // llama.cpp / OpenAI need the id of the call they answer
});

test('invalid calls and an unlimited loop are contained: one retry hint, then a forced answer without tools', async () => {
	const llm = new ScriptedLlm(async (request, call) => (request.tools ? [toolCall('cli', { command: `skills ${call}` })] : [text('Итог по тому, что удалось узнать.')]));
	const settings = { ...SETTINGS, agentMaxRounds: 3 };
	const events = await agent(llm, 'x', settings);
	assert.equal(llm.calls.length, 4);
	assert.equal(llm.calls.at(-1).tools, undefined);
	assert.equal(events.at(-1).text, 'Итог по тому, что удалось узнать.');

	const sloppy = new ScriptedLlm(async (request, call) => (call === 1 ? [{ type: 'tool_calls', calls: [{ name: 'delete_everything', arguments: {} }] }] : [text('Не получилось.')]));
	const result = await agent(sloppy, 'x');
	assert.match(result.find((event) => event.type === 'tool.end').summary, /only tool is cli/);
});

test('an expired token inside a command stops the answer with 401 instead of being explained to the model', async () => {
	const expired = new AgentCli({
		skills: [{ name: 'students', commands: [{ name: 'count', usage: 'students count', run: async () => { throw Object.assign(new Error('Java API returned HTTP 401'), { statusCode: 401 }); } }] }],
		guides: new Map([['students', { summary: 's', body: '', text: 's' }]]),
		index: new SemanticIndex({ embedder: new HashingEmbedder() }),
		settings: SETTINGS,
	});
	await assert.rejects(
		() => collect(runAgent({ llm: new ScriptedLlm(async () => [toolCall('cli', { command: 'students count' })]), cli: expired, session: { active: null }, ctx, history: [], question: 'q', settings: SETTINGS, agentName: 'S' })),
		(error) => error.statusCode === 401,
	);
});

test('/students style pinning starts with that skill already active', async () => {
	const llm = new ScriptedLlm(async () => [text('Прямо отвечаю.')]);
	await agent(llm, 'сколько?', SETTINGS, { active: 'students' });
	assert.match(llm.calls[0].messages[0].content, /Active skill: students/);
	assert.doesNotMatch(llm.calls[0].messages[0].content, /Skills that may fit/);
});

test('"all" selection (or no match) lists every skill name instead of a ranked few', async () => {
	const llm = new ScriptedLlm(async () => [text('ok')]);
	await agent(llm, 'сколько студентов', { ...SETTINGS, agentSkillSelection: 'all' });
	const prompt = llm.calls[0].messages[0].content;
	for (const name of cli.names) assert.match(prompt, new RegExp(`- ${name}:`));
});

test('context pruning shrinks the OLDEST command outputs first and never touches questions or answers', () => {
	const messages = [
		{ role: 'system', content: 's'.repeat(100) },
		{ role: 'user', content: 'question' },
		{ role: 'tool', content: 'a'.repeat(3000) },
		{ role: 'tool', content: 'b'.repeat(3000) },
		{ role: 'tool', content: 'c'.repeat(3000) },
		{ role: 'tool', content: 'd'.repeat(3000) },
	];
	const pruned = pruneContext(messages, 7000);
	assert.equal(pruned, 2);
	assert.match(messages[2].content, /^\[output omitted: 3000 characters\]$/);
	assert.match(messages[3].content, /omitted/);
	assert.equal(messages[4].content.length, 3000); // the newest two stay whole
	assert.equal(messages[1].content, 'question');
	assert.equal(pruneContext(messages, 100_000), 0);
});

// ------------------------------------------------------------------ the point of it all: how much the model has to read

test('context cost: the model reads a fraction of what the "everything up front" design needed', async () => {
	const identity = { username: 'alice', role: 'USER' };
	const base = { agentName: 'Stupid', identity, date: '2026-12-22', protocol: 'tool', allSkills: false, active: null, cli };
	const candidates = await cli.candidates('chuyển app sang nền tối', { limit: 4 });
	const firstRound = buildAgentSystemPrompt({ ...base, candidates }).length + JSON.stringify(CLI_TOOL).length;
	const afterUse = buildAgentSystemPrompt({ ...base, candidates, active: 'appearance', uiState: { mode: 'light', fontScale: 100 } }).length + JSON.stringify(CLI_TOOL).length;
	const textProtocol = buildAgentSystemPrompt({ ...base, candidates, protocol: 'text' }).length;

	const tools = createTools({ settings: SETTINGS });
	const legacyTools = JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters }))).length;
	const everythingUpFront = legacyTools + playgroundSystemPrompt().length + cli.names.map((name) => cli.summary(name) + cli.usageLines(name) + cli.guideBody(name)).join('').length;

	console.log(`# context (characters): first round ${firstRound}, after choosing a skill ${afterUse}, text protocol ${textProtocol}; everything up front would be ${everythingUpFront}`);
	assert.ok(firstRound < 1800, `first round is ${firstRound}`);
	assert.ok(afterUse < 2600, `after use is ${afterUse}`);
	assert.ok(textProtocol < firstRound, 'the text protocol sends no tool schema');
	assert.ok(firstRound * 6 < everythingUpFront, `${firstRound} vs ${everythingUpFront}`);
});
