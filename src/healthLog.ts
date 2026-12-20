// What the package saw while it ran, for the checks in
// `@absolutejs/logs/health`: writing lines, preparing them, file rotation,
// flushing, the app's callbacks, and how many lines were lost or are errors.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Nothing from a log line is kept.

export type LogsHealthSeries =
	| 'callbacks'
	| 'drain'
	| 'prepare'
	| 'rotation'
	| 'writing';

/** A failure's meaning. Refused credentials last until someone acts. */
export type LogsFailureKind =
	| 'credentials'
	| 'busy'
	| 'timeout'
	| 'down'
	/** The disk has no room, or may not be written to. These last, as above. */
	| 'full'
	| 'denied'
	| 'rejected'
	| 'error';

export type LogsHealthEvent = {
	at: number;
	/** The part, so each is judged by itself. Never anything from a line. */
	key: string;
	kind: LogsFailureKind | 'success';
	ok: boolean;
};

export type LogsHealthCounts = { failed: number; ok: number };

type LogsHealthLog = {
	/** Every outcome by minute: events are spaced and capped, shares are not. */
	counts: Map<string, Map<number, LogsHealthCounts>>;
	lastSuccess: Map<string, number>;
	loggers: Set<{ counters: WeakRef<{ pending: number }>; limit: number }>;
	series: Map<LogsHealthSeries, LogsHealthEvent[]>;
	waiting: Map<symbol, { series: LogsHealthSeries; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const SUCCESS_SPACING_MS = 1_000;
const LINES = 'lines:all';
const ERROR_LINES = 'lines:error';
const STATE = Symbol.for('@absolutejs/logs/health-log');

const isLog = (value: unknown): value is LogsHealthLog =>
	value instanceof Object &&
	Reflect.get(value, 'series') instanceof Map &&
	Reflect.get(value, 'counts') instanceof Map &&
	Reflect.get(value, 'loggers') instanceof Set;

const sharedLog = () => {
	const existing: unknown = Reflect.get(globalThis, STATE);
	if (isLog(existing)) return existing;
	const fresh: LogsHealthLog = {
		counts: new Map(),
		lastSuccess: new Map(),
		loggers: new Set(),
		series: new Map(),
		waiting: new Map()
	};
	Reflect.set(globalThis, STATE, fresh);

	return fresh;
};

const log = sharedLog();

const count = (
	name: string,
	added: Partial<LogsHealthCounts>,
	when: number
) => {
	const minutes = log.counts.get(name) ?? new Map();
	log.counts.set(name, minutes);
	const minute = Math.floor(when / MINUTE) * MINUTE;
	let counts = minutes.get(minute);
	if (!counts) {
		counts = { failed: 0, ok: 0 };
		minutes.set(minute, counts);
		for (const at of minutes.keys())
			if (at < when - RETENTION_MS) minutes.delete(at);
	}
	counts.failed += added.failed ?? 0;
	counts.ok += added.ok ?? 0;
};

const append = (series: LogsHealthSeries, event: LogsHealthEvent) => {
	const events = log.series.get(series) ?? [];
	events.push(event);
	if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
	log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordLogsSuccess = (
	series: LogsHealthSeries,
	key: string,
	when = Date.now()
) => {
	const name = `${series}:${key}`;
	count(name, { ok: 1 }, when);
	const last = log.lastSuccess.get(name);
	if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
	log.lastSuccess.set(name, when);
	append(series, { at: when, key, kind: 'success', ok: true });
};

export const recordLogsProblem = (
	series: LogsHealthSeries,
	key: string,
	kind: LogsFailureKind,
	when = Date.now()
) => {
	const name = `${series}:${key}`;
	count(name, { failed: 1 }, when);
	log.lastSuccess.delete(name);
	append(series, { at: when, key, kind, ok: false });
};

/** Lines at least one sink took, or that nobody will ever see. */
export const recordLines = (written: number, lost: number, when = Date.now()) =>
	count(LINES, { failed: lost, ok: written }, when);

/** Lines at `error` or `fatal`. */
export const recordErrorLine = (when = Date.now()) =>
	count(ERROR_LINES, { ok: 1 }, when);

const read = (value: unknown, name: string): unknown =>
	value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
/* Sinks often wrap the reason they failed. */
const causesOf = (error: unknown) => {
	const chain: unknown[] = [];
	for (
		let link = error;
		link instanceof Object &&
		chain.length < MAX_CAUSES &&
		!chain.includes(link);
		link = read(link, 'cause')
	)
		chain.push(link);

	return chain;
};

const kindOf = (error: unknown): LogsFailureKind => {
	const text = ['name', 'code', 'message']
		.map((name) => read(error, name))
		.filter((part) => typeof part === 'string')
		.join(' ');
	const status = Number(read(error, 'status') ?? read(error, 'statusCode'));
	const state = String(read(error, 'code') ?? '');
	if (/^(?:ENOSPC|EDQUOT)$/u.test(state)) return 'full';
	if (/^(?:EACCES|EPERM|EROFS)$/u.test(state)) return 'denied';
	if (status === 401 || status === 403 || /unauthori[sz]ed/iu.test(text))
		return 'credentials';
	if (
		status === 429 ||
		/^(?:EMFILE|ENFILE)$/u.test(state) ||
		/rate.?limit|too many (?:requests|clients|connections)/iu.test(text)
	)
		return 'busy';
	if (status === 408 || /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text))
		return 'timeout';
	if (
		(status >= 500 && status < 600) ||
		/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ConnectionRefused|fetch failed|unable to connect|connection (?:closed|ended|terminated)|CONNECTION_/iu.test(
			text
		)
	)
		return 'down';
	if (status >= 400 && status < 500) return 'rejected';

	return 'error';
};

/** The first cause that says more than "it failed". */
export const logsFailureKind = (error: unknown): LogsFailureKind =>
	causesOf(error)
		.map(kindOf)
		.find((kind) => kind !== 'error') ?? 'error';

export const recordLogsFailure = (
	series: LogsHealthSeries,
	key: string,
	error: unknown
) => recordLogsProblem(series, key, logsFailureKind(error));

/** Note that something started; call the result when it is over. */
export const startLogsWait = (series: LogsHealthSeries) => {
	const wait = Symbol(series);
	log.waiting.set(wait, { series, startedAt: Date.now() });

	return () => void log.waiting.delete(wait);
};

const countsSince = (name: string, since: number, until = Infinity) => {
	const total: LogsHealthCounts = { failed: 0, ok: 0 };
	for (const [minute, counts] of log.counts.get(name) ?? []) {
		if (minute + MINUTE <= since || minute >= until) continue;
		total.failed += counts.failed;
		total.ok += counts.ok;
	}

	return total;
};
export const logsCounts = (
	series: LogsHealthSeries,
	key: string,
	since: number
) => countsSince(`${series}:${key}`, since);
export const linesSince = (since: number) => countsSince(LINES, since);
export const errorLines = (since: number, until?: number) =>
	countsSince(ERROR_LINES, since, until).ok;

export type LoggerGauge = { limit: number; pending: number };
/** Follow a logger's queue for as long as the logger is in use. */
export const watchLogger = (counters: { pending: number }, limit: number) => {
	for (const gauge of log.loggers)
		if (!gauge.counters.deref()) log.loggers.delete(gauge);
	log.loggers.add({ counters: new WeakRef(counters), limit });
};
export const loggerGauges = (): LoggerGauge[] =>
	[...log.loggers].flatMap(({ counters, limit }) => {
		const live = counters.deref();

		return live ? [{ limit, pending: live.pending }] : [];
	});

export const logsWaitingSince = (series: LogsHealthSeries) =>
	[...log.waiting.values()]
		.filter((wait) => wait.series === series)
		.map((wait) => wait.startedAt);

export const logsHealthEvents = (series: LogsHealthSeries) => {
	const oldest = Date.now() - RETENTION_MS;

	return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearLogsHealthLog = () => {
	log.counts.clear();
	log.lastSuccess.clear();
	log.loggers.clear();
	log.series.clear();
	log.waiting.clear();
};
