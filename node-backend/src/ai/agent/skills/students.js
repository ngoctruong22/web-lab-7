import { CliError } from '../cli-parser.js';
import { callTool, clip, oneLine } from './common.js';

const FILTER_FLAGS = { group: 'string', dorm: 'int', foreign: 'bool', local: 'bool' };
const SORTS = ['isuid', 'fullname', 'groupname', 'dormitorynumber', 'roomnumber', 'settlementterm'];
const SORT_NAMES = { isuid: 'isuId', fullname: 'fullName', groupname: 'groupName', dormitorynumber: 'dormitoryNumber', roomnumber: 'roomNumber', settlementterm: 'settlementTerm' };

function filters(flags, usage) {
	if (flags.foreign && flags.local) throw new CliError('Use either --foreign or --local, not both', { usage });
	return {
		...(flags.group ? { groupName: flags.group } : {}),
		...(flags.dorm !== undefined ? { dormitoryNumber: flags.dorm } : {}),
		...(flags.foreign ? { foreigner: true } : {}),
		...(flags.local ? { foreigner: false } : {}),
	};
}

const describe = (flags) => {
	const parts = [];
	if (flags.group) parts.push(`group ${flags.group}`);
	if (flags.dorm !== undefined) parts.push(`dorm ${flags.dorm}`);
	if (flags.foreign) parts.push('foreign');
	if (flags.local) parts.push('local');
	if (flags.text) parts.push(`text "${flags.text}"`);
	return parts.length > 0 ? ` (${parts.join(', ')})` : '';
};

const line = (s) => `${s.isuId} ${s.fullName} | group ${s.groupName} | dorm ${s.dormitoryNumber} room ${s.roomNumber} | since ${s.settlementTerm}${s.foreigner ? ' | foreign' : ''}`;

export function createStudentsSkill({ tools }) {
	const call = (name, args, ctx) => callTool(tools, name, args, ctx);
	return {
		name: 'students',
		commands: [
			{
				name: 'count',
				usage: 'students count [--group G] [--dorm N] [--foreign|--local] [--text S]',
				flags: { ...FILTER_FLAGS, text: 'string' },
				async run({ flags }, ctx) {
					const result = await call('students_count', { ...filters(flags, this.usage), ...(flags.text ? { search: flags.text } : {}) }, ctx);
					return `${result.count} students${describe(flags)}`;
				},
			},
			{
				name: 'list',
				usage: 'students list [--group G] [--dorm N] [--foreign|--local] [--limit N<=25] [--page N] [--sort isuId|fullName|groupName|dormitoryNumber|roomNumber|settlementTerm] [--desc]',
				flags: { ...FILTER_FLAGS, limit: 'int', page: 'int', sort: 'string', desc: 'bool' },
				async run({ flags }, ctx) {
					if (flags.sort && !SORTS.includes(flags.sort.toLowerCase())) throw new CliError(`--sort must be one of: ${Object.values(SORT_NAMES).join(', ')}`, { usage: this.usage });
					const result = await call('students_list', {
						...filters(flags, this.usage),
						size: flags.limit ?? 10,
						...(flags.page !== undefined ? { page: flags.page } : {}),
						...(flags.sort ? { sortBy: SORT_NAMES[flags.sort.toLowerCase()] } : {}),
						...(flags.desc ? { sortDirection: 'desc' } : {}),
					}, ctx);
					if (result.items.length === 0) return `No students${describe(flags)}`;
					const more = result.totalElements > (result.page + 1) * result.size ? `\n(page ${result.page + 1} of ${result.totalPages}; --page ${result.page + 1} for the next)` : '';
					return `${result.totalElements} students${describe(flags)}, showing ${result.items.length}:\n${result.items.map(line).join('\n')}${more}`;
				},
			},
			{
				name: 'find',
				usage: 'students find <text> [--limit N<=20]',
				flags: { limit: 'int' },
				min: 1,
				async run({ positional, flags }, ctx) {
					const query = positional.join(' ');
					const result = await call('students_search', { query: clip(query, 200), limit: flags.limit ?? 10 }, ctx);
					if (result.items.length === 0) return `No students match "${query}"`;
					return `${result.totalFound} found for "${query}", showing ${result.shown}:\n${result.items.map(line).join('\n')}`;
				},
			},
			{
				name: 'get',
				usage: 'students get <isuId>',
				min: 1,
				async run({ positional }, ctx) {
					try {
						return line(await call('student_get', { isuId: positional[0] }, ctx));
					} catch (error) {
						if (error.statusCode === 404) return `No student with ISU id ${positional[0]}`;
						throw error;
					}
				},
			},
			{
				name: 'stats',
				usage: 'students stats [group|dorm|foreign|year] [--group G] [--dorm N] [--foreign|--local] [--top N]',
				flags: { ...FILTER_FLAGS, top: 'int' },
				async run({ positional, flags }, ctx) {
					const by = { group: 'groupName', dorm: 'dormitoryNumber', foreign: 'foreigner', foreigner: 'foreigner', year: 'settlementYear' }[(positional[0] ?? 'group').toLowerCase()];
					if (!by) throw new CliError('Count by group, dorm, foreign or year', { usage: this.usage });
					const result = await call('students_stats', { groupBy: by, topN: flags.top ?? 10, ...filters(flags, this.usage) }, ctx);
					const head = `${result.total} students${describe(flags)}${result.truncated ? `, counted over the first ${result.scanned} only` : ''}, by ${positional[0] ?? 'group'}:`;
					const rows = result.buckets.map((bucket) => `${bucket.key}: ${bucket.count}`);
					if (result.otherCount > 0) rows.push(`others (${result.distinctValues - result.buckets.length}): ${result.otherCount}`);
					return [head, ...rows].join('\n');
				},
			},
		],
	};
}

export { oneLine };
