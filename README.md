# @absolutejs/logs

Structured log primitive for the AbsoluteJS substrate. Levels, child
loggers, sinks (console-JSON, console-pretty, memory, rotating file),
optional secret redaction via
[`@absolutejs/secrets`](https://github.com/absolutejs/secrets),
optional trace-id correlation via
[`@absolutejs/telemetry`](https://github.com/absolutejs/telemetry).

## Install

```bash
bun add @absolutejs/logs
```

## Quick start

```ts
import { createLogger, consoleJsonSink, rotatingFileSink } from '@absolutejs/logs';


const log = createLogger({
  level: 'info',
  fields: { service: 'api', region: 'us-east-2' },
  sinks: [
    consoleJsonSink(),
    rotatingFileSink({ path: '/var/log/api/app.log', maxBytes: 10_000_000, keep: 5 }),
  ],
  maxPending: 1024,
});

log.info('User signed in', { userId: 'u_42', tenant: 'acme' });
// → {"at":1700000000000,"level":"info","message":"User signed in","tenant":"acme","fields":{"service":"api","region":"us-east-2","userId":"u_42"}}

const requestLog = log.child({ requestId: 'req_1' });
requestLog.warn('rate limit exceeded', { remaining: 0 });
await log.close()
```

## Levels

`trace` → `debug` → `info` → `warn` → `error` → `fatal`. Filter at
`level`; bump at runtime with `log.setLevel('debug')` (SIGUSR2-style
incident triage).

## Sinks

| Sink | Purpose |
| --- | --- |
| `consoleJsonSink()` | One JSON line per event. stdout for `< errorThreshold`, stderr above. |
| `consolePrettySink()` | Human-readable lines for local dev. |
| `memorySink()` | In-process FIFO buffer. `.inspect()` + `.clear()` for tests. |
| `rotatingFileSink({ path, maxBytes, keep })` | Append-only file with size-based rotation. |

Custom sinks just implement `LogSink`: `{ name?, write, flush?, close? }`.

## Migration from 0.2

1. Supply a nonempty sink array. Use a supported level and error threshold. Set positive safe integers for memory history (default 1,000), file rotation bytes (default 10 MiB), retained files (1–1,000, default 5) and pending events (default 1,024). Use one rotating writer per path. Rotation happens before the next append after the threshold is reached.
2. Size `maxPending` for the logger and all children together. It counts events from preparation through the final sink write. A synchronous write releases its slot immediately. When full, the newest event is dropped. Monitor cumulative `dropped` and current `pending`. The limit counts events, so independently bound payload sizes. Use `onDrop({ reason, pending, dropped })` for an out-of-band alert. Async notifications of the same kind are coalesced while the hook is busy. Counters include every failure.
3. Await each flush and the final close. Strict drains reject with `LogDrainError` after all sinks have been attempted. Each drain reports the interval since the previous drain began. Later writes wait for the flush boundary. Close stops intake immediately, shares its promise with repeated closes and ignores subsequent log calls. Set `drainMode: 'best-effort'` to resolve after failures while still recording metrics. Bound asynchronous dependencies in the host. A promise that never settles keeps the drain open.
4. Error hooks now receive a generic error, sink name (or logger) and synthetic event. Keep sink names free of secrets. Hooks run outside the drain and their failures are isolated. Avoid reporting failures through the same logger. For detailed underlying errors, instrument the sink privately.

```ts
import { LogDrainError } from '@absolutejs/logs';

try {
  await log.flush()
} catch (error) {
  if (!(error instanceof LogDrainError)) throw error
  console.warn('Log delivery incomplete', error.failures)
}
```

The summary counts preparationErrors, writeErrors, dropped, flushErrors and closeErrors. Metrics also include calls passing the level filter in logged, successful writes per destination in writes and sink failures by name in sinkErrors. Give custom sinks distinct names for separate counters. Partial delivery is possible. Avoid blindly replaying a failed interval.

## Composition and diagnostics

- Pass `redact: text => broker.redact(text)` to process serialized JSON. Only values matched by your broker are covered. Exclude secrets at the source, including encoded or escaped values. A thrown redactor, invalid output or a nonserializable event such as a circular reference fails closed. Preserve event shape, time and severity. Each sink receives an independent JSON snapshot.
- Pass `readTraceId: readActiveTraceId` from Telemetry to correlate spans. A failed lookup omits the trace ID. Asynchronous processing can finish out of order. A completed write means the sink callback settled. Filesystem durability and downstream ingestion are sink-specific.
- Run `absolute doctor --logs` or `absolute-doctor --logs` to check literal settings, sink construction and callback wiring. Dynamic inputs require runtime checks. Test file permissions, rollover and redaction with representative data before production.

## Health checks

`@absolutejs/logs/health` gives a status page its checks, for
[`@absolutejs/health`](https://github.com/absolutejs/health):

```ts
import { createHealthChecker } from '@absolutejs/health';
import { createLogsHealthChecks } from '@absolutejs/logs/health';

const checker = createHealthChecker({ checks: createLogsHealthChecks() });
```

| Check | Warns | Fails |
| --- | --- | --- |
| `logs_writing` | 1% of a sink's writes failed, or one hasn't finished for a minute (each sink is judged by itself) | 3 in a row or half of them; at once for a full disk, a forbidden file or a refused key |
| `logs_lost` | any line reached no sink at all, in the last hour: dropped, not prepared, or logged after `close` | half of at least 20 |
| `logs_backlog` | a logger's queue is half of `maxPending` | 90% |
| `logs_preparing` | 1% of lines couldn't be redacted or turned into JSON | 3 in a row or half of them |
| `logs_rotation` | a log file couldn't be rotated | 3 in a row or half of them; at once for a forbidden folder |
| `logs_flushing` | a sink's `flush` or `close` failed, or hasn't finished for a minute | 3 in a row or half of them |
| `logs_callbacks` | `readTraceId`, `onDrop` or `onError` threw or rejected (each is judged by itself) | 3 in a row or half of them |
| `logs_error_rate` | at least 20 `error` or `fatal` lines in 5 minutes, and 10 times the usual number | never |

All of them are for the team; `describe` can make one public. Everything records
as it runs, quiet is never broken, and messages never hold sink names or
anything from a line. `logs_error_rate` needs 10 minutes to learn what is usual.

Options: `windowMs` (5 min), `failAfter` (3), `warnShare` (0.01),
`warnRateTimes` (10), `stuckAfterMs` (1 min), `graceMs` (2 min after start,
while a failing check passes with `observed.wouldBe`), `exclude`, `describe` and
`group`. The log is per process: each instance reports what it saw itself.

When a file can't be rotated, lines are still written to it and each write is
reported as failed until rotation works again.

## License

BUSL-1.1 with named carveout against hosted log-management platforms.
Change date: 2030-05-31 (Apache 2.0).
