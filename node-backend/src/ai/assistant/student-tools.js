import { NotIndexedError } from '../rag/rag-service.js';

/**
 * The functions the LLM may call. Rules that make this safe:
 *  - READ-ONLY. No tool creates, edits or deletes anything: messages from the chat and fields of student
 *    records are untrusted text, and a model that read an injected instruction must not be able to act on it.
 *  - Every call runs with the caller's own access token (ctx.java is bound to it). Java decides what that
 *    user may see; there is no service account and nothing is cached across users.
 *  - Arguments are validated before use; results are trimmed and capped before they go back to the model.
 *  - `notes` of a student is never returned (free text, injection risk, not needed for these questions).
 */
const STUDENT_FIELDS = 'isuId (string), fullName, groupName, dormitoryNumber, roomNumber, settlementTerm (YYYY-MM-DD), foreigner (boolean)';
const MAX_RESULT_CHARS = 6_000;

function publicStudent(student) {
	return {
		isuId: String(student.isuId),
		fullName: student.fullName,
		groupName: student.groupName,
		dormitoryNumber: student.dormitoryNumber,
		roomNumber: student.roomNumber,
		settlementTerm: student.settlementTerm,
		foreigner: student.foreigner,
	};
}

const filterProperties = {
	groupName: { type: 'string', maxLength: 100, description: 'exact group name, e.g. "M3101"' },
	dormitoryNumber: { type: 'integer', minimum: 1, maximum: 999, description: 'dormitory number' },
	foreigner: { type: 'boolean', description: 'true = only foreign students, false = only local' },
};

export const STATS_GROUPINGS = Object.freeze(['groupName', 'dormitoryNumber', 'foreigner', 'settlementYear']);

function bucketKey(student, groupBy) {
	switch (groupBy) {
		case 'groupName': return student.groupName || '(none)';
		case 'dormitoryNumber': return `dorm ${student.dormitoryNumber}`;
		case 'foreigner': return student.foreigner ? 'foreign' : 'local';
		default: return String(student.settlementTerm ?? '').slice(0, 4) || '(unknown)';
	}
}

/** Aggregates by scanning the paged API (the backend has no stats endpoint). Capped, and says when it was capped. */
export async function collectStudentStats(java, { groupBy, filters = {}, topN = 10, maxRows, signal }) {
	const buckets = new Map();
	let scanned = 0;
	let total = 0;
	let foreigners = 0;
	for (let page = 0; ; page += 1) {
		const response = await java.listStudents({ ...filters, page, size: 100, signal });
		total = response.totalElements;
		for (const student of response.content) {
			const key = bucketKey(student, groupBy);
			buckets.set(key, (buckets.get(key) ?? 0) + 1);
			if (student.foreigner) foreigners += 1;
		}
		scanned += response.content.length;
		if (response.content.length === 0 || page + 1 >= response.totalPages || scanned >= maxRows) break;
	}
	const sorted = [...buckets.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
	const shown = sorted.slice(0, topN);
	return {
		groupBy,
		total,
		scanned,
		truncated: scanned < total,
		foreignersInScanned: foreigners,
		distinctValues: sorted.length,
		buckets: shown.map(([key, count]) => ({ key, count })),
		otherCount: sorted.slice(topN).reduce((sum, [, count]) => sum + count, 0),
	};
}

export function createTools({ settings }) {
	return [
		{
			name: 'students_list',
			description: `Lists students (one page). Student fields: ${STUDENT_FIELDS}.`,
			parameters: {
				type: 'object',
				properties: {
					...filterProperties,
					page: { type: 'integer', minimum: 0, maximum: 100000, description: 'page number from 0' },
					size: { type: 'integer', minimum: 1, maximum: 25, description: 'rows per page, default 10' },
					sortBy: { type: 'string', enum: ['isuId', 'fullName', 'groupName', 'dormitoryNumber', 'roomNumber', 'settlementTerm'] },
					sortDirection: { type: 'string', enum: ['asc', 'desc'] },
				},
			},
			async execute(args, ctx) {
				const response = await ctx.java.listStudents({ ...args, size: args.size ?? 10, signal: ctx.signal });
				return {
					items: response.content.map(publicStudent),
					page: response.page,
					size: response.size,
					totalElements: response.totalElements,
					totalPages: response.totalPages,
				};
			},
			summarize: (result) => `${result.items.length} of ${result.totalElements} students`,
		},
		{
			name: 'students_count',
			description: 'Counts students, optionally only those matching the filters or a text query.',
			parameters: {
				type: 'object',
				properties: { ...filterProperties, search: { type: 'string', maxLength: 255, description: 'free text matched against name, group, room' } },
			},
			async execute(args, ctx) {
				const response = await ctx.java.listStudents({ ...args, page: 0, size: 1, signal: ctx.signal });
				return { count: response.totalElements, filters: args };
			},
			summarize: (result) => `${result.count} students`,
		},
		{
			name: 'students_search',
			description: `Finds students by free text (name, group, room...). Student fields: ${STUDENT_FIELDS}.`,
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', maxLength: 255, description: 'text to look for' },
					limit: { type: 'integer', minimum: 1, maximum: 20, description: 'max rows, default 10' },
				},
				required: ['query'],
			},
			async execute(args, ctx) {
				const response = await ctx.java.listStudents({ search: args.query, page: 0, size: args.limit ?? 10, signal: ctx.signal });
				return { items: response.content.map(publicStudent), totalFound: response.totalElements, shown: response.content.length };
			},
			summarize: (result) => `${result.shown} of ${result.totalFound} found`,
		},
		{
			name: 'student_get',
			description: `Returns one student by ISU id. Student fields: ${STUDENT_FIELDS}.`,
			parameters: {
				type: 'object',
				properties: { isuId: { type: 'string', pattern: '^[1-9][0-9]{0,18}$', description: 'ISU id (digits)' } },
				required: ['isuId'],
			},
			async execute(args, ctx) {
				return publicStudent(await ctx.java.getStudent(args.isuId, { signal: ctx.signal }));
			},
			summarize: (result) => result.fullName,
		},
		{
			name: 'students_stats',
			description: 'Statistics: how many students per group, per dormitory, local vs foreign, or per settlement year. Optionally restricted by filters.',
			parameters: {
				type: 'object',
				properties: {
					...filterProperties,
					groupBy: { type: 'string', enum: [...STATS_GROUPINGS], description: 'what to count by' },
					topN: { type: 'integer', minimum: 1, maximum: 30, description: 'largest buckets to return, default 10' },
				},
				required: ['groupBy'],
			},
			async execute(args, ctx) {
				const { groupBy, topN, ...filters } = args;
				return collectStudentStats(ctx.java, { groupBy, filters, topN: topN ?? 10, maxRows: settings.statsMaxRows, signal: ctx.signal });
			},
			summarize: (result) => `${result.distinctValues} groups over ${result.scanned} students${result.truncated ? ' (partial)' : ''}`,
		},
		{
			name: 'telegram_search_ads',
			description: 'Searches the Telegram flea-market chat (ads: items for sale, prices, services) by meaning. Returns the best matching messages with author and date.',
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', maxLength: 300, description: 'what to look for, in the language of the chat (Russian)' },
					limit: { type: 'integer', minimum: 1, maximum: 8, description: 'fragments to return, default 4' },
				},
				required: ['query'],
			},
			requires: 'rag',
			async execute(args, ctx) {
				try {
					const items = await ctx.rag.search(args.query, { limit: args.limit ?? 4, signal: ctx.signal });
					for (const item of items) ctx.sources.set(item.messageId, item);
					return { found: items.length, messages: items.map(({ messageId, author, date, text, replyToId }) => ({ messageId, author, date, text, replyToId })) };
				} catch (error) {
					if (error instanceof NotIndexedError) return { found: 0, messages: [], note: 'The chat has not been indexed yet.' };
					throw error;
				}
			},
			summarize: (result) => `${result.found} messages`,
		},
		{
			name: 'whoami',
			description: 'Returns the username and role (ADMIN or USER) of the person chatting.',
			parameters: { type: 'object', properties: {} },
			async execute(args, ctx) {
				return { username: ctx.identity.username, role: ctx.identity.role };
			},
			summarize: (result) => `${result.username} (${result.role})`,
		},
	];
}

export function toolSpecs(tools) {
	return tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
}

export function clipResult(result) {
	const text = JSON.stringify(result);
	return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}…[truncated]` : text;
}
