export const LOG_LEVELS = Object.freeze([
	'trace',
	'debug',
	'info',
	'warn',
	'error',
	'fatal'
] as const);
export const dynamic = Symbol('dynamic');
export const targets = [
	'createLogger',
	'consoleJsonSink',
	'consolePrettySink',
	'memorySink',
	'rotatingFileSink'
];
export function validLevel(
	value: unknown
): value is (typeof LOG_LEVELS)[number] {
	return typeof value === 'string' && LOG_LEVELS.some((v) => v === value);
}
export function text(v: unknown) {
	return typeof v === 'string' && v.trim().length > 0 && !v.includes('\0');
}
export function record(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}
export function check(
	name: string,
	field: (key: string) => unknown,
	callback: (key: string) => unknown
) {
	const issues: string[] = [];
	function optional(key: string, ok: (v: unknown) => boolean, detail: string) {
		const v = field(key);
		if (v !== undefined && v !== dynamic && !ok(v)) issues.push(detail);
	}
	function integer(key: string, max = Number.MAX_SAFE_INTEGER) {
		optional(
			key,
			(v) =>
				typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= max,
			'Use a positive integer for ' + key + ' up to ' + max + '.'
		);
	}
	function fn(key: string, required = false) {
		const v = callback(key);
		if (v !== dynamic && v !== true && (required || v !== undefined))
			issues.push('Supply a function for ' + key + '.');
	}
	switch (name) {
		case 'createLogger':
			optional('level', validLevel, 'Choose a supported log level.');
			integer('maxPending');
			optional(
				'drainMode',
				(v) => v === 'strict' || v === 'best-effort',
				'Choose strict or best-effort drainMode.'
			);
			optional('fields', record, 'Supply a fields object.');
			for (const k of ['onError', 'onDrop', 'redact', 'clock', 'readTraceId'])
				fn(k);
			break;
		case 'sink':
			optional('name', text, 'Use a nonempty sink name.');
			fn('write', true);
			fn('flush');
			fn('close');
			break;
		case 'memorySink':
			integer('max');
			break;
		case 'rotatingFileSink': {
			const path = field('path');
			if (path !== dynamic && !text(path))
				issues.push('Provide a nonempty log file path.');
			integer('keep', 1000);
			integer('maxBytes');
			break;
		}
		default:
			optional(
				'errorThreshold',
				validLevel,
				'Choose a supported errorThreshold.'
			);
			fn('write');
	}
	return issues;
}
export function validate(name: string, value: unknown) {
	if (!record(value)) throw TypeError('Expected ' + name + ' options');
	const issues = check(
		name,
		(k) => value[k],
		(k) => (value[k] === undefined ? undefined : typeof value[k] === 'function')
	);
	if (issues.length) throw TypeError(issues.join(' '));
}
