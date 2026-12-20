/**
 * `@absolutejs/logs/health` — logging's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * All of them are for the team: people using the app notice none of this.
 *
 *   const checker = createHealthChecker({ checks: createLogsHealthChecks() });
 *
 * Nothing to wire, and quiet is never broken. What the lines say doesn't
 * matter, except that `logs_error_rate` counts how many are errors.
 */
import type {
	CheckResult,
	HealthCheckDefinition,
	HealthDescription,
	HealthStatus
} from '@absolutejs/health';
import {
	errorLines,
	linesSince,
	loggerGauges,
	logsCounts,
	logsHealthEvents,
	logsWaitingSince,
	type LogsFailureKind,
	type LogsHealthEvent,
	type LogsHealthSeries
} from './healthLog';

export { clearLogsHealthLog, type LogsHealthEvent } from './healthLog';

export type LogsHealthCheckName =
	| 'logs_writing'
	| 'logs_lost'
	| 'logs_backlog'
	| 'logs_preparing'
	| 'logs_rotation'
	| 'logs_flushing'
	| 'logs_callbacks'
	| 'logs_error_rate';

export type LogsHealthOptions = {
	/** Suggested status page heading, for checks you make public. */
	group?: string;
	/** The window failures are counted over. Default 5 min. */
	windowMs?: number;
	/** Failures in a row, with no success between, that fail a check. Default 3.
	 *  A full disk, a forbidden file and a refused key fail at once. */
	failAfter?: number;
	/** Share of attempts failing that warns. Default 0.01. */
	warnShare?: number;
	/** How many times the usual number of error lines warns. Default 10. */
	warnRateTimes?: number;
	/** Something unanswered for this long warns. Default 1 min. */
	stuckAfterMs?: number;
	/** After the checks are created, how long a failing check passes (with
	 *  `observed.wouldBe`). Default 2 min. */
	graceMs?: number;
	/** Leave out checks for parts the app doesn't use. */
	exclude?: readonly LogsHealthCheckName[];
	/** Per check: change its title, impact, audience, group or summary. */
	describe?: Partial<Record<LogsHealthCheckName, Partial<HealthDescription>>>;
	/** Clock, for tests. */
	now?: () => number;
};

const SOURCE = '@absolutejs/logs';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PERCENT = 100;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SHARE = 0.01;
const DEFAULT_WARN_RATE = 10;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* Fewer lines say little about a share or a rate. */
const MANY_TO_JUDGE = 20;
/* What is usual takes this long to learn. */
const BASELINE_MS = 10 * MINUTE;
const BACKLOG_WARN = 0.5;
const BACKLOG_FAIL = 0.9;

/* These stay until someone acts, so one is enough. */
const LASTING: ReadonlySet<LogsHealthEvent['kind']> = new Set([
	'credentials',
	'denied',
	'full'
] as const);
const REASONS: Partial<Record<LogsFailureKind, string>> = {
	busy: ': it is turning requests away',
	credentials: ': the key or password is refused',
	denied: ': the file or folder may not be written to',
	down: ": it can't be reached",
	full: ': the disk is full',
	rejected: ': it refuses what is sent',
	timeout: ": it doesn't answer in time"
};

const verdict = (
	status: HealthStatus,
	message: string,
	observed?: Record<string, unknown>
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly LogsHealthEvent[]) =>
	events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
	`${count} ${word}${count === 1 ? '' : 's'}`;

const percent = (share: number) => Math.round(share * PERCENT * 10) / 10;

const reason = (events: readonly LogsHealthEvent[]) => {
	const [first] = events;

	return first &&
		first.kind !== 'success' &&
		events.every((event) => event.kind === first.kind)
		? (REASONS[first.kind] ?? '')
		: '';
};

export const createLogsHealthChecks = (options: LogsHealthOptions = {}) => {
	const now = options.now ?? Date.now;
	const createdAt = now();
	const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
	const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
	const warnShare = options.warnShare ?? DEFAULT_WARN_SHARE;
	const warnRate = options.warnRateTimes ?? DEFAULT_WARN_RATE;
	const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	const excluded = new Set(options.exclude ?? []);

	const graced = (result: CheckResult): CheckResult =>
		result.status !== 'pass' && now() - createdAt < graceMs
			? verdict('pass', `Starting: ${result.message}`, {
					...result.observed,
					wouldBe: result.status
				})
			: result;

	const checks: HealthCheckDefinition[] = [];
	const add = (
		name: LogsHealthCheckName,
		description: Omit<HealthDescription, 'audience'>,
		check: () => CheckResult
	) => {
		if (excluded.has(name)) return;
		const audience = options.describe?.[name]?.audience ?? 'team';
		checks.push({
			check: async () => graced(check()),
			describe: {
				...(options.group && audience === 'public' && { group: options.group }),
				...description,
				...options.describe?.[name],
				audience,
				source: SOURCE
			},
			kind: 'readiness',
			name
		});
	};

	/* Each part is judged by itself, so one that always fails can't hide behind
	 * the others. */
	const judge = (
		series: LogsHealthSeries,
		words: { failed: string; working: string }
	) => {
		const since = now() - windowMs;
		const events = logsHealthEvents(series).filter(
			(event) => event.at >= since
		);
		const steps = [...new Set(events.map((event) => event.key))].map((key) => {
			const own = events.filter((event) => event.key === key);
			const counts = logsCounts(series, key, since);

			return {
				counts,
				failures: own.filter((event) => !event.ok),
				row: failuresInRow(own),
				share: counts.failed / Math.max(1, counts.failed + counts.ok)
			};
		});
		const worst = steps.toSorted((a, b) => b.row.length - a.row.length);
		const stuck = logsWaitingSince(series).filter(
			(startedAt) => now() - startedAt >= stuckAfterMs
		).length;
		const observed = {
			failures: steps.reduce((sum, step) => sum + step.counts.failed, 0),
			failuresInRow: worst[0]?.row.length ?? 0,
			stuck,
			successes: steps.reduce((sum, step) => sum + step.counts.ok, 0),
			windowMs
		};
		const lasting = worst.find(({ row }) =>
			LASTING.has(row.at(-1)?.kind ?? 'success')
		);
		if (lasting)
			return verdict(
				'fail',
				`${words.failed}${reason(lasting.row.slice(-1))}`,
				observed
			);
		const [longest] = worst;
		if (longest && longest.row.length >= failAfter)
			return verdict(
				'fail',
				`${words.failed} ${plural(longest.row.length, 'time')} in a row${reason(longest.row)}`,
				observed
			);
		const message = (step: (typeof steps)[number]) =>
			`${words.failed} ${plural(step.counts.failed, 'time')} in the last ${windowMs / MINUTE} min${reason(step.failures)}`;
		const broken = steps.find(
			({ counts, share }) =>
				counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE
		);
		if (broken) return verdict('fail', message(broken), observed);
		const some = steps.find(
			({ failures, share }) => failures.length > 0 && share >= warnShare
		);
		if (some) return verdict('warn', message(some), observed);
		if (stuck > 0)
			return verdict(
				'warn',
				`${words.failed}: ${stuck} unanswered for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
				observed
			);

		return verdict('pass', words.working, observed);
	};

	add(
		'logs_writing',
		{
			impact: 'degraded',
			summary:
				"Some or all log lines aren't written where they should be, so problems are harder to look into.",
			title: 'Writing logs'
		},
		() =>
			judge('writing', {
				failed: 'Writing log lines failed',
				working: 'Log lines are being written'
			})
	);

	add(
		'logs_lost',
		{
			impact: 'degraded',
			summary: 'Some log lines were lost for good.',
			title: 'Lost log lines'
		},
		() => {
			const { failed, ok } = linesSince(now() - HOUR);
			const observed = {
				lost: failed,
				lostPercent: percent(failed / Math.max(1, failed + ok)),
				written: ok
			};
			if (failed === 0)
				return verdict(
					'pass',
					'No log lines were lost in the last hour',
					observed
				);

			return verdict(
				failed + ok >= MANY_TO_JUDGE && failed >= ok ? 'fail' : 'warn',
				`${plural(failed, 'log line')} lost in the last hour`,
				observed
			);
		}
	);

	add(
		'logs_backlog',
		{
			impact: 'degraded',
			summary:
				'Log lines come in faster than they are written. When the queue is full, new lines are dropped.',
			title: 'Log lines waiting'
		},
		() => {
			const fullest = loggerGauges().toSorted(
				(a, b) => b.pending / b.limit - a.pending / a.limit
			)[0] ?? { limit: 1, pending: 0 };
			const share = fullest.pending / fullest.limit;
			if (share < BACKLOG_WARN)
				return verdict(
					'pass',
					'Log lines are written as they come in',
					fullest
				);

			return verdict(
				share >= BACKLOG_FAIL ? 'fail' : 'warn',
				`The queue of log lines to write is ${percent(share)}% full`,
				fullest
			);
		}
	);

	add(
		'logs_preparing',
		{
			impact: 'degraded',
			summary:
				"Log lines are dropped before they are written, because their secrets can't be removed or their fields can't be turned into text.",
			title: 'Preparing log lines'
		},
		() =>
			judge('prepare', {
				failed: 'Preparing log lines failed',
				working: 'Log lines are ready to be written'
			})
	);

	add(
		'logs_rotation',
		{
			impact: 'degraded',
			summary:
				"The log file can't be replaced by a new one, so it keeps growing and can fill the disk.",
			title: 'Log file size'
		},
		() =>
			judge('rotation', {
				failed: 'Starting a new log file failed',
				working: 'Log files are replaced when they get too large'
			})
	);

	add(
		'logs_flushing',
		{
			impact: 'degraded',
			summary:
				"Lines a sink holds back aren't written out, and can be lost when the app stops.",
			title: 'Flushing logs'
		},
		() =>
			judge('drain', {
				failed: 'Flushing the logs failed',
				working: 'Logs are flushed'
			})
	);

	add(
		'logs_callbacks',
		{
			impact: 'degraded',
			summary:
				"The app's own code around logging breaks: alerts about lost lines, or linking lines to traces.",
			title: 'Logging callbacks'
		},
		() =>
			judge('callbacks', {
				failed: 'A logging callback failed',
				working: 'Logging callbacks work'
			})
	);

	add(
		'logs_error_rate',
		{
			impact: 'degraded',
			summary: 'The app suddenly logs far more errors than usual.',
			title: 'Number of errors logged'
		},
		() => {
			const since = now() - windowMs;
			const from = Math.max(since - HOUR + windowMs, createdAt);
			const learned = since - from;
			const recent = errorLines(since);
			// Whole minutes are counted, so the two spans never share one.
			const before = errorLines(from, Math.floor(since / MINUTE) * MINUTE);
			const usual = (before / Math.max(learned, 1)) * windowMs;
			const observed = { recent, usual: Math.round(usual) };

			return learned >= BASELINE_MS &&
				recent >= MANY_TO_JUDGE &&
				recent / Math.max(usual, 1) >= warnRate
				? verdict(
						'warn',
						`${plural(recent, 'error')} logged in the last ${windowMs / MINUTE} min, usually about ${Math.round(usual)}`,
						observed
					)
				: verdict('pass', 'No unusual number of errors', observed);
		}
	);

	return checks;
};
