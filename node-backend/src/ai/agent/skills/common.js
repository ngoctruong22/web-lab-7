import { CliError } from '../cli-parser.js';

export const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
export const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

/** CSS color keywords: the only names accepted, so a mistyped name is reported instead of silently ignored by the browser. */
const CSS_COLOR_NAMES = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki
darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet
deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow
grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow
lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen
linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise
mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown
seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
whitesmoke yellow yellowgreen`.split(/\s+/));

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNCTIONAL = /^(?:rgb|hsl)a?\(\s*[\d.%\s,/-]+\)$/i;

/** @returns {string} a color the browser will understand, lower-cased names, or throws a CliError that says what to write. */
export function parseColor(value, usage) {
	const text = String(value ?? '').trim();
	if (HEX.test(text) || FUNCTIONAL.test(text)) return text;
	if (CSS_COLOR_NAMES.has(text.toLowerCase())) return text.toLowerCase();
	throw new CliError(`"${clip(text, 30)}" is not a color: write #rrggbb or an English CSS color name (red, navy, teal...)`, { usage });
}

export function requireWords(positional, count, usage, what) {
	if (positional.length < count) throw new CliError(`Missing ${what}`, { usage });
}

/** Calls one of the read-only tool implementations (validated like a model call would be). */
export async function callTool(tools, name, args, ctx) {
	const tool = tools.find((item) => item.name === name);
	if (!tool) throw new CliError(`Internal error: tool ${name} is not available`);
	const { validateArguments } = await import('../../assistant/schema-validator.js');
	const validated = validateArguments(tool.parameters, args);
	if (!validated.ok) throw new CliError(validated.errors.join('; '));
	return tool.execute(validated.value, ctx);
}
