import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	clearLogsHealthLog,
	createLogsHealthChecks,
	type LogsHealthCheckName,
	type LogsHealthOptions
} from '../src/health';
import {
	logsFailureKind,
	recordErrorLine,
	recordLogsProblem,
	recordLogsSuccess
} from '../src/healthLog';
import {
	createLogger,
	memorySink,
	rotatingFileSink,
	type LoggerOptions
} from '../src/index';

const MINUTE = 60_000;
const run = async (
	name: LogsHealthCheckName,
	options: LogsHealthOptions = {}
) => {
	const check = createLogsHealthChecks({ graceMs: 0, ...options }).find(
		(candidate) => candidate.name === name
	);
	if (!check) throw new Error(`no ${name}`);

	return check.check();
};
const status = async (name: LogsHealthCheckName, options?: LogsHealthOptions) =>
	(await run(name, options)).status;
const later = (ms: number) => ({ now: () => Date.now() + ms });
const logger = (options: Partial<LoggerOptions> = {}) =>
	createLogger({
		drainMode: 'best-effort',
		onError: () => {},
		sinks: [memorySink()],
		...options
	});
const failing = (code: string) => ({
	name: 'remote',
	write: async () => {
		throw Object.assign(new Error('secret-host said no'), { code });
	}
});
const inFolder = async (use: (dir: string) => Promise<void>) => {
	const dir = await mkdtemp(join(tmpdir(), 'logs-health-'));
	try {
		await use(dir);
	} finally {
		await rm(dir, { force: true, recursive: true });
	}
};

beforeEach(clearLogsHealthLog);

describe('logs health checks', () => {
	test('pass when nothing has happened, and when lines are written', async () => {
		const pass = async () => {
			for (const check of createLogsHealthChecks({ graceMs: 0 }))
				expect((await check.check()).status).toBe('pass');
		};
		await pass();
		const log = logger({ readTraceId: () => 'trace', redact: (text) => text });
		for (let index = 0; index < 30; index += 1) log.error('bad', { index });
		await log.close();
		await pass();
		expect((await run('logs_lost')).observed).toMatchObject({ written: 30 });
	});

	test('describe themselves, for the team unless told otherwise', () => {
		const described = new Map(
			createLogsHealthChecks({
				describe: { logs_writing: { audience: 'public', title: 'Logs' } },
				exclude: ['logs_rotation'],
				group: 'Monitoring'
			}).map((check) => [check.name, check.describe])
		);
		expect(described.has('logs_rotation')).toBe(false);
		expect(described.get('logs_writing')).toMatchObject({
			audience: 'public',
			group: 'Monitoring',
			source: '@absolutejs/logs',
			title: 'Logs'
		});
		expect(described.get('logs_lost')?.audience).toBe('team');
		expect(described.get('logs_lost')).not.toHaveProperty('group');
	});

	test('pass during the grace period, and forget old failures', async () => {
		for (let index = 0; index < 3; index += 1)
			recordLogsProblem('writing', 'remote', 'down');
		const result = await run('logs_writing', { graceMs: MINUTE });
		expect(result.status).toBe('pass');
		expect(result.observed?.wouldBe).toBe('fail');
		expect(await status('logs_writing')).toBe('fail');
		expect(await status('logs_writing', later(10 * MINUTE))).toBe('pass');
	});

	test('one broken sink fails while the others work, and no line is lost', async () => {
		const log = logger({ sinks: [memorySink(), failing('ECONNREFUSED')] });
		for (let index = 0; index < 3; index += 1) log.info('private text');
		await log.flush();
		const result = await run('logs_writing');
		expect(result).toMatchObject({
			message: "Writing log lines failed 3 times in a row: it can't be reached",
			status: 'fail'
		});
		expect(JSON.stringify(result)).not.toMatch(/private|secret|remote/u);
		expect(await status('logs_lost')).toBe('pass');
	});

	test('a full disk and a forbidden file fail at once', async () => {
		for (const [code, reason] of [
			['ENOSPC', 'the disk is full'],
			['EACCES', 'may not be written to']
		] as const) {
			clearLogsHealthLog();
			for (let index = 0; index < 50; index += 1)
				recordLogsSuccess('writing', 'remote');
			const log = logger({ sinks: [failing(code)] });
			log.info('x');
			await log.flush();
			const result = await run('logs_writing');
			expect(result.status).toBe('fail');
			expect(result.message).toContain(reason);
			expect((await run('logs_lost')).observed).toMatchObject({ lost: 1 });
		}
	});

	test('a sink that never answers warns, and fills the queue', async () => {
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const log = logger({
			maxPending: 10,
			sinks: [{ name: 'slow', write: () => held }]
		});
		for (let index = 0; index < 5; index += 1) log.info('x');
		expect(await status('logs_writing', later(2 * MINUTE))).toBe('warn');
		expect(await run('logs_backlog')).toMatchObject({
			observed: { limit: 10, pending: 5 },
			status: 'warn'
		});
		for (let index = 0; index < 7; index += 1) log.info('x');
		expect(await status('logs_backlog')).toBe('fail');
		expect(await run('logs_lost')).toMatchObject({
			message: '2 log lines lost in the last hour',
			status: 'warn'
		});
		release();
		await log.flush();
		expect(await status('logs_backlog')).toBe('pass');
		expect(await status('logs_writing', later(2 * MINUTE))).toBe('pass');
	});

	test('a broken redactor fails, one bad call site warns', async () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const log = logger({ redact: (text) => text });
		for (let index = 0; index < 20; index += 1) log.info('fine');
		log.info('bad', circular);
		await log.flush();
		expect(await status('logs_preparing')).toBe('warn');
		clearLogsHealthLog();
		const redacting = logger({
			redact: () => {
				throw new Error('vault is gone');
			}
		});
		for (let index = 0; index < 3; index += 1) redacting.info('x');
		await redacting.flush();
		expect(await status('logs_preparing')).toBe('fail');
		expect((await run('logs_lost')).observed).toMatchObject({ lost: 3 });
	});

	test('lines logged after close are counted as lost', async () => {
		const log = logger();
		await log.close();
		log.debug('below the level');
		expect(await status('logs_lost')).toBe('pass');
		log.info('too late');
		expect(await status('logs_lost')).toBe('warn');
	});

	test('failing flushes and callbacks are seen', async () => {
		const log = logger({
			maxPending: 1,
			onDrop: () => {
				throw new Error('chat is down');
			},
			readTraceId: () => {
				throw new Error('no tracer');
			},
			sinks: [
				{
					flush: async () => {
						throw new Error('no');
					},
					write: () => Bun.sleep(5)
				}
			]
		});
		for (let index = 0; index < 3; index += 1) {
			log.info('x');
			log.info('dropped');
			await log.flush();
		}
		expect(await status('logs_flushing')).toBe('fail');
		expect((await run('logs_callbacks')).observed).toMatchObject({
			failures: 6
		});
		expect(await status('logs_callbacks')).toBe('fail');
	});

	test('a file that cannot be rotated keeps every line', () =>
		inFolder(async (dir) => {
			const path = join(dir, 'app.log');
			await writeFile(path, '{}\n');
			await mkdir(`${path}.1`);
			const log = logger({
				sinks: [rotatingFileSink({ keep: 1, maxBytes: 1, path })]
			});
			for (let index = 0; index < 3; index += 1) log.info('kept');
			await log.flush();
			expect((await readFile(path, 'utf8')).match(/kept/gu)).toHaveLength(3);
			expect(await status('logs_rotation')).toBe('fail');
			expect(await status('logs_writing')).toBe('pass');
			expect(await status('logs_lost')).toBe('pass');
			await rm(`${path}.1`, { recursive: true });
			log.info('next');
			await log.flush();
			expect(await readFile(path, 'utf8')).toContain('next');
			expect(await readFile(`${path}.1`, 'utf8')).toContain('kept');
			expect(await status('logs_rotation')).toBe('warn');
		}));

	test('a removed folder is made again', () =>
		inFolder(async (dir) => {
			const path = join(dir, 'logs', 'app.log');
			const log = logger({ sinks: [rotatingFileSink({ path })] });
			log.info('one');
			await log.flush();
			await rm(join(dir, 'logs'), { recursive: true });
			log.info('two');
			await log.flush();
			expect(await readFile(path, 'utf8')).toContain('two');
			expect(await status('logs_writing')).toBe('pass');
		}));

	test('far more errors than usual warns, once usual is known', async () => {
		const now = Date.now();
		for (let minute = 10; minute < 50; minute += 1)
			recordErrorLine(now - minute * MINUTE);
		for (let index = 0; index < 60; index += 1) recordErrorLine(now);
		expect(await status('logs_error_rate')).toBe('pass');
		let clock = now - 60 * MINUTE;
		const check = createLogsHealthChecks({
			graceMs: 0,
			now: () => clock
		}).find(({ name }) => name === 'logs_error_rate');
		clock = now;
		expect(await check?.check()).toMatchObject({
			message: '60 errors logged in the last 5 min, usually about 4',
			status: 'warn'
		});
	});

	test('failures are told apart by their cause', () => {
		const kind = (cause: unknown) =>
			logsFailureKind(new Error('sink failed', { cause }));
		expect(kind({ code: 'ENOSPC' })).toBe('full');
		expect(kind({ code: 'EROFS' })).toBe('denied');
		expect(kind({ code: 'EMFILE' })).toBe('busy');
		expect(kind({ status: 401 })).toBe('credentials');
		expect(kind({ code: 'EPIPE' })).toBe('down');
		expect(kind({ name: 'TimeoutError' })).toBe('timeout');
		expect(kind({ status: 422 })).toBe('rejected');
		expect(kind('odd')).toBe('error');
	});
});
