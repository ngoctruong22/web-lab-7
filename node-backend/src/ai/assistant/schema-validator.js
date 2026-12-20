/**
 * Tiny strict validator for tool arguments (the subset of JSON Schema the tools use). The model's
 * arguments are untrusted input: unknown keys are rejected, numbers are range-checked, strings capped.
 */
export function validateArguments(schema, args) {
	const errors = [];
	const input = args === undefined || args === null ? {} : args;
	if (typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['arguments must be an object'] };

	const properties = schema.properties ?? {};
	for (const key of Object.keys(input)) {
		if (!Object.hasOwn(properties, key)) errors.push(`unknown argument "${key}"`);
	}
	const value = {};
	for (const [name, rule] of Object.entries(properties)) {
		let item = input[name];
		if (item === undefined || item === null || item === '') {
			if (schema.required?.includes(name)) errors.push(`"${name}" is required`);
			continue;
		}
		// models often send numbers as strings
		if ((rule.type === 'integer' || rule.type === 'number') && typeof item === 'string' && item.trim() !== '') item = Number(item);
		if (rule.type === 'boolean' && typeof item === 'string') {
			if (item === 'true') item = true;
			else if (item === 'false') item = false;
		}
		switch (rule.type) {
			case 'string':
				if (typeof item !== 'string') errors.push(`"${name}" must be a string`);
				else if (item.length > (rule.maxLength ?? 500)) errors.push(`"${name}" is too long`);
				else if (rule.pattern && !new RegExp(rule.pattern).test(item)) errors.push(`"${name}" has an invalid format`);
				else if (rule.enum && !rule.enum.includes(item)) errors.push(`"${name}" must be one of: ${rule.enum.join(', ')}`);
				else value[name] = item.trim();
				break;
			case 'integer':
			case 'number':
				if (typeof item !== 'number' || !Number.isFinite(item) || (rule.type === 'integer' && !Number.isInteger(item))) errors.push(`"${name}" must be ${rule.type === 'integer' ? 'an integer' : 'a number'}`);
				else if ((rule.minimum !== undefined && item < rule.minimum) || (rule.maximum !== undefined && item > rule.maximum)) errors.push(`"${name}" must be between ${rule.minimum} and ${rule.maximum}`);
				else value[name] = item;
				break;
			case 'boolean':
				if (typeof item !== 'boolean') errors.push(`"${name}" must be true or false`);
				else value[name] = item;
				break;
			default:
				errors.push(`"${name}" has an unsupported type`);
		}
	}
	return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}
