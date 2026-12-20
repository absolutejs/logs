import { test, expect } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	createLogger,
	memorySink,
	rotatingFileSink,
	consoleJsonSink,
	consolePrettySink,
	LogDrainError,
	type LogEvent
} from '../src/index';
function gate() {
	let release!: () => void;
	const wait = new Promise<void>((r) => {
		release = r;
	});
	return { wait, release };
}
test('reject invalid and unbounded settings before logging', () => {
	for (const bad of [-1, 0, NaN, Infinity, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
		expect(() => memorySink({ max: bad })).toThrow();
		expect(() => rotatingFileSink({ path: 'x', keep: bad })).toThrow();
		expect(() => rotatingFileSink({ path: 'x', maxBytes: bad })).toThrow();
		expect(() =>
			createLogger({ sinks: [memorySink()], maxPending: bad })
		).toThrow();
	}
	for (const bad of [
		{ sinks: [] },
		{ sinks: [{}] },
		{ sinks: [{ write() {}, close: 3 }] },
		{ level: 'other' },
		{ redact: true },
		{ fields: [] },
		{ drainMode: 'mute' }
	])
		expect(() =>
			createLogger({ sinks: [memorySink()], ...bad } as never)
		).toThrow();
	expect(() => rotatingFileSink({ path: ' ' })).toThrow();
	expect(() => rotatingFileSink({ path: 'x', keep: 1001 })).toThrow();
	expect(() => consolePrettySink({ write: true } as never)).toThrow();
	expect(() => consoleJsonSink({ errorThreshold: 'no' } as never)).toThrow();
	expect(() =>
		createLogger({ sinks: [memorySink()] }).setLevel('bad' as never)
	).toThrow();
});
test('child close joins trace, redaction, writes, flush and close exactly once', async () => {
	const trace = gate(),
		write = gate(),
		steps: string[] = [];
	class Slow {
		name = 'slow';
		async write(event: LogEvent) {
			await write.wait;
			steps.push(this.name + event.traceId + event.message);
		}
		flush() {
			steps.push('flush');
		}
		close() {
			steps.push('close');
		}
	}
	const log = createLogger({
		sinks: [new Slow()],
		readTraceId: async () => {
			await trace.wait;
			return 'id';
		},
		redact: async (text) => text.replace('secret', 'safe')
	});
	log.info('secret');
	const closing = log.child({}).close();
	expect(log.close()).toBe(closing);
	log.info('late');
	await Bun.sleep(1);
	expect(steps).toEqual([]);
	trace.release();
	await Bun.sleep(1);
	expect(steps).toEqual([]);
	write.release();
	await closing;
	expect(steps).toEqual(['slowidsafe', 'flush', 'close']);
	expect(log.metrics().pending).toBe(0);
});
test('flush fences later writes and reports only its own interval', async () => {
	const lock = gate(),
		sink = memorySink();
	const log = createLogger({
		sinks: [sink, { write() {}, flush: () => lock.wait }],
		onError: () => {}
	});
	log.info('a');
	const f = log.flush();
	log.info('b');
	log.info('bad', { x: 1n });
	await Bun.sleep(1);
	expect(sink.inspect().length).toBe(1);
	lock.release();
	await f;
	await expect(log.flush()).rejects.toBeInstanceOf(LogDrainError);
	await log.close();
	expect(sink.inspect().map((x) => x.message)).toEqual(['a', 'b']);
});
test('overflow drops newest across children, isolates rejecting hooks and bounds retained work', async () => {
	const lock = gate(),
		drops: unknown[] = [],
		sink = memorySink();
	const log = createLogger({
		sinks: [sink, { write: () => lock.wait }],
		maxPending: 2,
		onDrop: async (info) => {
			drops.push(info);
			throw Error('secret');
		}
	});
	log.info('a');
	log.child({}).warn('b');
	for (let i = 0; i < 5000; i++) log.error('secret');
	expect(log.metrics()).toMatchObject({ pending: 2, dropped: 5000 });
	expect(drops).toEqual([{ reason: 'overflow', pending: 2, dropped: 1 }]);
	lock.release();
	await expect(log.flush()).rejects.toMatchObject({
		failures: { dropped: 5000 }
	});
	log.info('c');
	await log.close();
	expect(sink.inspect().map((e) => e.message)).toEqual(['a', 'b', 'c']);
});
test('synchronous writes release capacity immediately and isolate mutations', async () => {
	const sink = memorySink({ max: 2 });
	const log = createLogger({
		sinks: [
			{
				write(e) {
					e.message = 'other';
				}
			},
			sink
		],
		maxPending: 1
	});
	for (let i = 0; i < 2000; i++) log.info(String(i));
	await log.close();
	expect(log.metrics()).toMatchObject({ dropped: 0, writes: 4000 });
	expect(sink.inspect().map((x) => x.message)).toEqual(['1998', '1999']);
});
test('no original data reaches hooks or sinks on serialization or redaction failure', async () => {
	const calls: unknown[] = [],
		sink = memorySink();
	for (const redact of [
		() => '{',
		() => '{}',
		async () => {
			throw Error('secret');
		}
	]) {
		const log = createLogger({
			sinks: [sink],
			redact,
			onError: async (e, s, event) => {
				calls.push([String(e), s, event]);
				throw Error('secret');
			}
		});
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		log.error('secret', cycle);
		log.info('secret');
		await expect(log.close()).rejects.toMatchObject({
			failures: { preparationErrors: 2 }
		});
	}
	expect(sink.inspect()).toEqual([]);
	expect(calls.length).toBeGreaterThan(0);
	expect(JSON.stringify(calls)).not.toContain('secret');
});
test('strict reports all phases and best-effort still counts them', async () => {
	for (const drainMode of ['strict', 'best-effort'] as const) {
		let closed = false;
		const fail = () => {
			throw Error('secret');
		};
		const log = createLogger({
			drainMode,
			onError: fail,
			sinks: [
				{ name: '__proto__', write: fail, flush: fail, close: fail },
				{
					write() {},
					close() {
						closed = true;
					}
				},
				consoleJsonSink({ write: async () => fail() })
			]
		});
		log.info('secret');
		const result = await log.close().catch((e) => e);
		if (drainMode === 'strict') {
			expect(result).toBeInstanceOf(LogDrainError);
			expect(String(result)).not.toContain('secret');
		} else expect(result).toBeUndefined();
		expect(closed).toBe(true);
		expect(log.metrics()).toMatchObject({
			writes: 1,
			writeErrors: 2,
			flushErrors: 1,
			closeErrors: 1
		});
		expect(log.metrics().sinkErrors['__proto__']).toBe(3);
	}
});
test('rotation failure is visible and a later write recovers', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'logs-rotate-'));
	try {
		const path = join(dir, 'out');
		await writeFile(path, 'old');
		await mkdir(path + '.1');
		const log = createLogger({
			sinks: [rotatingFileSink({ path, keep: 1, maxBytes: 1 })],
			onError: () => {}
		});
		log.info('first');
		await expect(log.flush()).rejects.toMatchObject({
			failures: { writeErrors: 1 }
		});
		// The line is kept, in the file that should have been replaced.
		expect(await readFile(path, 'utf8')).toMatch(/^old.*first/);
		await rm(path + '.1', { recursive: true });
		log.info('next');
		await log.close();
		expect(JSON.parse(await readFile(path, 'utf8')).message).toBe('next');
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
