/**
 * @absolutejs/logs — structured log primitive for the AbsoluteJS
 * substrate.
 *
 * Closes the second part of G9 (observability triad). The runtime's
 * `onLog` callback emits per-tenant stdout/stderr lines; this
 * package gives applications a structured way to emit those lines.
 *
 * Composes with the rest of the substrate:
 *
 *   - **`@absolutejs/secrets`** — pass `redact: broker.redact` and
 *     every serialized event flows through the redactor before
 *     hitting a sink. Only values matched by the configured redactor are scrubbed.
 *   - **`@absolutejs/telemetry`** — pass `readTraceId:
 *     readActiveTraceId` and every event carries the active OTel
 *     trace id, correlating logs to spans.
 *   - **`@absolutejs/metrics`** — `logger.metrics()` returns a
 *     `LoggerMetrics` shape; pair with a collector subpath later.
 *
 * No hard deps either direction — both integration points are
 * function-typed options.
 */

import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

// =============================================================================
// Types
// =============================================================================

import {
	recordErrorLine,
	recordLines,
	recordLogsFailure,
	recordLogsSuccess,
	startLogsWait,
	watchLogger
} from './healthLog';
import { LOG_LEVELS, validLevel, record, validate } from './rules';
export { LOG_LEVELS };
export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_RANK: Record<LogLevel, number> = {
	debug: 1,
	error: 4,
	fatal: 5,
	info: 2,
	trace: 0,
	warn: 3
};

/** A single structured log event. */
export type LogEvent = {
	at: number;
	level: LogLevel;
	message: string;
	/** Tenant identifier — useful for per-tenant log isolation downstream. */
	tenant?: string;
	/** OTel trace id (typically pulled via `readActiveTraceId()`). */
	traceId?: string;
	/** Static + dynamic fields — anything JSON-serializable. */
	fields?: Record<string, unknown>;
};

/**
 * A sink consumes events. Returning a Promise lets the logger await
 * batched writers; returning void is fine for synchronous sinks like
 * stdout.
 */
export type LogSink = {
	readonly name?: string;
	write: (event: LogEvent) => Promise<void> | void;
	flush?: () => Promise<void> | void;
	close?: () => Promise<void> | void;
};

export type LoggerMetrics = LogFailures & {
	pending: number;
	/** Total `logger.<level>()` calls that passed the level filter. */
	logged: Record<LogLevel, number>;
	/** Successful sink writes (one per sink per event). */
	writes: number;

	/** Per-sink error counts (keyed by `sink.name` or `'sink-<index>'`). */
	sinkErrors: Record<string, number>;
};

export type LoggerOptions = {
	sinks: LogSink[];
	maxPending?: number;
	drainMode?: 'strict' | 'best-effort';
	onDrop?: (info: {
		reason: 'overflow';
		pending: number;
		dropped: number;
	}) => void;
	/** Default `'info'`. Events below this level are dropped before any sink runs. */
	level?: LogLevel;
	/** Static fields merged into every event. */
	fields?: Record<string, unknown>;
	/**
	 * Optional redactor applied to the SERIALIZED event JSON before each
	 * sink writes. Pass `broker.redact` from `@absolutejs/secrets` to
	 * strip known secrets out of any serialized field.
	 */
	redact?: (text: string) => string | Promise<string>;
	/**
	 * Override for `@absolutejs/telemetry`'s `readActiveTraceId()`. Pass
	 * `readActiveTraceId` to stamp the active OTel trace id onto every
	 * event. If omitted, events have no traceId.
	 */
	readTraceId?: () => string | undefined | Promise<string | undefined>;
	/** Override `Date.now()`. Useful for tests. */
	clock?: () => number;
	/** Receives a sanitized error and synthetic event. Default console.warn. */
	onError?: (error: unknown, sinkName: string, event: LogEvent) => void;
};

export type Logger = {
	trace: (message: string, fields?: Record<string, unknown>) => void;
	debug: (message: string, fields?: Record<string, unknown>) => void;
	info: (message: string, fields?: Record<string, unknown>) => void;
	warn: (message: string, fields?: Record<string, unknown>) => void;
	error: (message: string, fields?: Record<string, unknown>) => void;
	fatal: (message: string, fields?: Record<string, unknown>) => void;
	/**
	 * Return a logger that merges `fields` into every event. The child
	 * shares the parent's sinks + metrics counters (operator sees one
	 * unified view), but writes never leak back the other direction.
	 */
	child: (fields: Record<string, unknown>) => Logger;
	/**
	 * Set the level threshold at runtime. Useful for `SIGUSR2 → bump to
	 * debug` patterns during incident triage.
	 */
	setLevel: (level: LogLevel) => void;
	/** Drain pending writes by calling `sink.flush?()` on every sink. */
	flush: () => Promise<void>;
	/** Flush + close every sink. Subsequent log calls are ignored. */
	close: () => Promise<void>;
	/** Operator-shaped cumulative counters. */
	metrics: () => LoggerMetrics;
};

// =============================================================================
// createLogger
// =============================================================================

export type LogFailures = {
	writeErrors: number;
	preparationErrors: number;
	dropped: number;
	flushErrors: number;
	closeErrors: number;
};
function emptyFailures(): LogFailures {
	return {
		writeErrors: 0,
		preparationErrors: 0,
		dropped: 0,
		flushErrors: 0,
		closeErrors: 0
	};
}
export class LogDrainError extends Error {
	readonly failures: Readonly<LogFailures>;
	constructor(counts: LogFailures) {
		super('Log delivery failed: ' + JSON.stringify(counts));
		this.name = 'LogDrainError';
		this.failures = Object.freeze({ ...counts });
	}
}
function batch() {
	return { tasks: new Set<Promise<void>>(), failures: emptyFailures() };
}
export const createLogger = (options: LoggerOptions): Logger => {
	validate('createLogger', options);
	if (!Array.isArray(options.sinks) || !options.sinks.length)
		throw TypeError('Supply at least one log sink');
	const sinks = Array.from(options.sinks, (s, i) => {
		validate('sink', s);
		return {
			name: s.name ?? 'sink-' + i,
			write: s.write.bind(s),
			flush: s.flush?.bind(s),
			close: s.close?.bind(s)
		};
	});
	const {
		clock = Date.now,
		onError,
		onDrop,
		redact,
		readTraceId,
		maxPending = 1024,
		drainMode = 'strict'
	} = options;
	let currentLevel = options.level ?? 'info';
	const counters: LoggerMetrics = {
		...emptyFailures(),
		logged: { debug: 0, error: 0, fatal: 0, info: 0, trace: 0, warn: 0 },
		pending: 0,
		writes: 0,
		sinkErrors: Object.create(null)
	};
	watchLogger(counters, maxPending);
	let current = batch();
	let closing: Promise<void> | undefined;
	let barrier: Promise<void> | undefined;
	const busy = new Set<string>();
	function notify(kind: string, hook: string, fn: () => unknown) {
		if (busy.has(kind)) return;
		busy.add(kind);
		const failed = (error: unknown) =>
			recordLogsFailure('callbacks', hook, error);
		try {
			const result = fn();
			if (
				result &&
				typeof (result as PromiseLike<unknown>).then === 'function'
			) {
				const release = () => {
					busy.delete(kind);
				};
				void Promise.resolve(result).then(
					() => {
						release();
						recordLogsSuccess('callbacks', hook);
					},
					(error) => {
						release();
						failed(error);
					}
				);
				return;
			}
			recordLogsSuccess('callbacks', hook);
		} catch (error) {
			/* Observer errors cannot trigger another notification. */
			failed(error);
		}
		busy.delete(kind);
	}
	function failure(
		counts: LogFailures,
		kind: keyof LogFailures,
		name?: string
	) {
		counts[kind]++;
		counters[kind]++;
		if (name !== undefined)
			counters.sinkErrors[name] = (counters.sinkErrors[name] ?? 0) + 1;
		if (kind === 'dropped') {
			if (onDrop)
				notify(kind, 'onDrop', () =>
					onDrop({
						reason: 'overflow',
						pending: counters.pending,
						dropped: counters.dropped
					})
				);
			return;
		}
		const message = '[logs] ' + kind;
		notify(kind, 'onError', () =>
			onError
				? onError(new Error(message), name ?? 'logger', {
						at: Date.now(),
						level: 'error',
						message
					})
				: console.warn(message)
		);
	}
	const emit = (
		level: LogLevel,
		base: Record<string, unknown>,
		message: string,
		fields?: Record<string, unknown>
	) => {
		if (LEVEL_RANK[level] < LEVEL_RANK[currentLevel]) return;
		if (LEVEL_RANK[level] >= LEVEL_RANK.error) recordErrorLine();
		if (closing) {
			recordLines(0, 1);
			return;
		}
		counters.logged[level]++;
		const { tasks, failures } = current;
		if (counters.pending >= maxPending) {
			failure(failures, 'dropped');
			recordLines(0, 1);
			return;
		}
		counters.pending++;
		// Reserve before calling user code so a reentrant drain sees this event.
		const gate = barrier;
		let done!: () => void;
		const token = new Promise<void>((resolve) => {
			done = resolve;
		});
		tasks.add(token);
		async function deliver() {
			let step = 'event';
			let landed = false;
			try {
				const merged = { ...base, ...fields };
				const event: LogEvent = { at: clock(), level, message };
				if (typeof merged.tenant === 'string') {
					event.tenant = merged.tenant;
					delete merged.tenant;
				}
				if (Object.keys(merged).length) event.fields = merged;
				// Snapshot before the first await. Never hand caller-owned objects to a sink.
				let raw = JSON.stringify(event);
				if (readTraceId) {
					try {
						const result = readTraceId();
						const id =
							result === undefined || typeof result === 'string'
								? result
								: await result;
						if (typeof id === 'string')
							raw = JSON.stringify({ ...JSON.parse(raw), traceId: id });
						recordLogsSuccess('callbacks', 'readTraceId');
					} catch (error) {
						/* Trace correlation is optional. */
						recordLogsFailure('callbacks', 'readTraceId', error);
					}
				}
				if (redact) {
					recordLogsSuccess('prepare', 'event');
					step = 'redact';
				}
				const transformed = redact ? redact(raw) : raw;
				const output =
					typeof transformed === 'string' ? transformed : await transformed;
				if (typeof output !== 'string') throw TypeError();
				const safe = JSON.parse(output);
				if (
					!record(safe) ||
					safe.level !== level ||
					safe.at !== event.at ||
					!Number.isFinite(safe.at) ||
					typeof safe.message !== 'string' ||
					(safe.fields !== undefined && !record(safe.fields)) ||
					[safe.traceId, safe.tenant].some(
						(v) => v !== undefined && typeof v !== 'string'
					)
				)
					throw TypeError();
				recordLogsSuccess('prepare', step);
				if (gate) await gate;
				const writes: Promise<void>[] = [];
				for (const [index, sink] of sinks.entries()) {
					const failed = (error: unknown) => {
						// The line itself was written; the rotation is counted apart.
						if (error instanceof RotationError) landed = true;
						else recordLogsFailure('writing', sink.name, error);
						failure(failures, 'writeErrors', sink.name);
					};
					const written = () => {
						landed = true;
						recordLogsSuccess('writing', sink.name);
						counters.writes++;
					};
					try {
						const outcome = sink.write(
							index === 0 ? (safe as LogEvent) : JSON.parse(output)
						);
						if (outcome === undefined) written();
						else {
							const over = startLogsWait('writing');
							writes.push(
								Promise.resolve(outcome).then(written, failed).finally(over)
							);
						}
					} catch (error) {
						failed(error);
					}
				}
				if (writes.length) await Promise.all(writes);
			} catch (error) {
				recordLogsFailure('prepare', step, error);
				failure(failures, 'preparationErrors');
			} finally {
				recordLines(landed ? 1 : 0, landed ? 0 : 1);
				counters.pending--;
				tasks.delete(token);
				done();
			}
		}
		void deliver();
	};
	function drain(close: boolean) {
		if (closing) return closing;
		const { tasks, failures } = current;
		current = batch();
		const prior = barrier;
		const operation = Promise.resolve().then(async () => {
			if (prior) await prior;
			await Promise.all(tasks);
			for (const phase of (close ? ['flush', 'close'] : ['flush']) as (
				| 'flush'
				| 'close'
			)[]) {
				await Promise.all(
					sinks.map(async (s) => {
						if (!s[phase]) return;
						const over = startLogsWait('drain');
						try {
							await s[phase]();
							recordLogsSuccess('drain', s.name);
						} catch (error) {
							recordLogsFailure('drain', s.name, error);
							failure(
								failures,
								phase === 'flush' ? 'flushErrors' : 'closeErrors',
								s.name
							);
						} finally {
							over();
						}
					})
				);
			}
			if (drainMode === 'strict' && Object.values(failures).some(Boolean))
				throw new LogDrainError(failures);
		});
		const settled = operation.catch(() => {});
		barrier = settled;
		void settled.then(() => {
			if (barrier === settled) barrier = undefined;
		});
		if (close) closing = operation;
		return operation;
	}
	const buildLogger = (baseFields: Record<string, unknown>): Logger => {
		const methods: Pick<Logger, LogLevel> = {
			debug: (m, f) => emit('debug', baseFields, m, f),
			error: (m, f) => emit('error', baseFields, m, f),
			fatal: (m, f) => emit('fatal', baseFields, m, f),
			info: (m, f) => emit('info', baseFields, m, f),
			trace: (m, f) => emit('trace', baseFields, m, f),
			warn: (m, f) => emit('warn', baseFields, m, f)
		};
		return {
			...methods,
			child: (childFields) => buildLogger({ ...baseFields, ...childFields }),
			close: () => drain(true),
			flush: () => drain(false),
			metrics: () => ({
				...counters,
				logged: { ...counters.logged },
				sinkErrors: { ...counters.sinkErrors }
			}),
			setLevel: (level) => {
				if (!validLevel(level)) throw TypeError('Invalid log level');
				currentLevel = level;
			}
		};
	};

	return buildLogger(options.fields ?? {});
};

// =============================================================================
// consoleJsonSink — one JSON line per event, stdout / stderr split by level
// =============================================================================

export type ConsoleJsonSinkOptions = {
	/** Levels at or above `errorThreshold` go to stderr. Default `'error'`. */
	errorThreshold?: LogLevel;
	/** Override `process.stdout.write`. Useful for tests. */
	write?: (chunk: string, stream: 'stdout' | 'stderr') => void;
};

function writeConsole(chunk: string, stream: 'stdout' | 'stderr') {
	return new Promise<void>((resolve, reject) => {
		process[stream].write(chunk, (error) =>
			error ? reject(error) : resolve()
		);
	});
}
export const consoleJsonSink = (
	options: ConsoleJsonSinkOptions = {}
): LogSink => {
	validate('consoleJsonSink', options);
	const threshold = LEVEL_RANK[options.errorThreshold ?? 'error'];
	const write = options.write ?? writeConsole;
	return {
		name: 'console-json',
		write: async (event) => {
			const stream = LEVEL_RANK[event.level] >= threshold ? 'stderr' : 'stdout';
			await write(`${JSON.stringify(event)}\n`, stream);
		}
	};
};

// =============================================================================
// consolePrettySink — human-readable lines for dev
// =============================================================================

export type ConsolePrettySinkOptions = {
	errorThreshold?: LogLevel;
	write?: (chunk: string, stream: 'stdout' | 'stderr') => void;
};

const LEVEL_PREFIX: Record<LogLevel, string> = {
	debug: 'DEBUG',
	error: 'ERROR',
	fatal: 'FATAL',
	info: 'INFO ',
	trace: 'TRACE',
	warn: 'WARN '
};

const formatTime = (ms: number): string => new Date(ms).toISOString();

export const consolePrettySink = (
	options: ConsolePrettySinkOptions = {}
): LogSink => {
	validate('consolePrettySink', options);
	const threshold = LEVEL_RANK[options.errorThreshold ?? 'error'];
	const write = options.write ?? writeConsole;
	return {
		name: 'console-pretty',
		write: async (event) => {
			const stream = LEVEL_RANK[event.level] >= threshold ? 'stderr' : 'stdout';
			const parts: string[] = [
				formatTime(event.at),
				LEVEL_PREFIX[event.level],
				event.message
			];
			if (event.tenant !== undefined) parts.push(`tenant=${event.tenant}`);
			if (event.traceId !== undefined) parts.push(`trace=${event.traceId}`);
			if (event.fields !== undefined && Object.keys(event.fields).length > 0) {
				parts.push(JSON.stringify(event.fields));
			}
			await write(`${parts.join(' ')}\n`, stream);
		}
	};
};

// =============================================================================
// memorySink — in-process FIFO for tests + in-process tailing
// =============================================================================

export type MemorySinkOptions = { max?: number };

export type MemorySink = LogSink & {
	inspect: () => ReadonlyArray<LogEvent>;
	clear: () => void;
};

export const memorySink = (options: MemorySinkOptions = {}): MemorySink => {
	validate('memorySink', options);
	const max = options.max ?? 1000;
	const events: LogEvent[] = [];
	return {
		clear: () => {
			events.length = 0;
		},
		inspect: () => [...events],
		name: 'memory',
		write: (event) => {
			events.push(event);
			while (events.length > max) events.shift();
		}
	};
};

// =============================================================================
// rotatingFileSink — size-based rotation, kept-history cap
// =============================================================================

export type RotatingFileSinkOptions = {
	path: string;
	/** Rotate when the current file exceeds this many bytes. Default 10 MB. */
	maxBytes?: number;
	/** Number of rotated files to keep. Default 5. */
	keep?: number;
};

/** The line was written, but to a file that should have been replaced. */
class RotationError extends Error {
	constructor(cause: unknown) {
		super('The log file could not be rotated', { cause });
		this.name = 'RotationError';
	}
}

export const rotatingFileSink = (options: RotatingFileSinkOptions): LogSink => {
	validate('rotatingFileSink', options);
	const path = options.path;
	const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
	const keep = options.keep ?? 5;
	let writeLock: Promise<void> = Promise.resolve();
	let dirEnsured = false;

	const missing = (error: unknown) =>
		(error as NodeJS.ErrnoException)?.code === 'ENOENT';
	const rotateIfNeeded = async () => {
		let size: number;
		try {
			size = (await stat(path)).size;
		} catch (error) {
			if (missing(error)) return false;
			throw error;
		}
		if (size < maxBytes) return false;
		for (let i = keep - 1; i >= 1; i--) {
			try {
				await rename(path + '.' + i, path + '.' + (i + 1));
			} catch (error) {
				if (!missing(error)) throw error;
			}
		}
		await rename(path, path + '.1');

		return true;
	};
	/* The directory can be removed while the app runs. */
	const append = async (line: string) => {
		try {
			await appendFile(path, line);
		} catch (error) {
			if (!missing(error)) throw error;
			await mkdir(dirname(path), { recursive: true });
			await appendFile(path, line);
		}
	};
	return {
		close: async () => {
			await writeLock;
		},
		flush: async () => {
			await writeLock;
		},
		name: 'rotating-file',
		write: async (event) => {
			const next = writeLock.then(async () => {
				if (!dirEnsured) {
					await mkdir(dirname(path), { recursive: true });
					dirEnsured = true;
				}
				let stuck: unknown;
				try {
					if (await rotateIfNeeded()) recordLogsSuccess('rotation', 'file');
				} catch (error) {
					recordLogsFailure('rotation', 'file', error);
					stuck = error;
				}
				// A file that grows too large beats losing every line after it.
				await append(`${JSON.stringify(event)}\n`);
				if (stuck !== undefined) throw new RotationError(stuck);
			});
			writeLock = next.catch(() => {});
			return next;
		}
	};
};
