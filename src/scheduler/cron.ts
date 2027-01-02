import { Cron, CronPattern } from "croner";

const MINUTE_MS = 60_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const WALL_CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;
const EXPLICIT_OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const MAX_DST_SKIP_ATTEMPTS = 120;
export const DEFAULT_MAX_MISSED_SCAN = 1_000;

export interface ZonedParts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getPartsFormatter(timezone: string): Intl.DateTimeFormat {
	let fmt = formatterCache.get(timezone);
	if (!fmt) {
		validateTimeZone(timezone);
		fmt = new Intl.DateTimeFormat("en-CA", {
			timeZone: timezone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
		formatterCache.set(timezone, fmt);
	}
	return fmt;
}

export function resolveLocalTimeZone(): string {
	const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
	if (typeof tz === "string" && tz.trim().length > 0) {
		try {
			validateTimeZone(tz);
			return tz;
		} catch {
			// Fall back to UTC below if host exposes an invalid tz string.
		}
	}
	return "UTC";
}

export function validateTimeZone(timezone: string): string {
	const trimmed = timezone.trim();
	if (!trimmed) {
		throw new Error("Timezone must not be empty.");
	}
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).format(new Date(0));
	} catch {
		throw new Error(`Invalid IANA timezone: "${trimmed}".`);
	}
	return trimmed;
}

export function getZonedParts(epochMs: number, timezone: string): ZonedParts {
	const formatted = getPartsFormatter(timezone).formatToParts(new Date(epochMs));
	const pick = (type: Intl.DateTimeFormatPartTypes): number => {
		const raw = formatted.find((p) => p.type === type)?.value;
		if (!raw) throw new Error(`Missing "${type}" part for timezone "${timezone}".`);
		return Number(raw);
	};
	return {
		year: pick("year"),
		month: pick("month"),
		day: pick("day"),
		hour: pick("hour"),
		minute: pick("minute"),
		second: pick("second"),
	};
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

export function formatZonedDateTime(epochMs: number, timezone: string): string {
	const p = getZonedParts(epochMs, timezone);
	return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

/**
 * Wall-clock minute identity in the schedule's timezone.
 * Used to deduplicate DST fall-back repeated wall-clock instants even though their UTC ms differ.
 */
export function wallClockKey(epochMs: number, timezone: string): string {
	const p = getZonedParts(epochMs, timezone);
	return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}@${timezone}`;
}

function getOffsetMs(epochMs: number, timezone: string): number {
	const p = getZonedParts(epochMs, timezone);
	const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
	return asUtc - Math.floor(epochMs / 1000) * 1000;
}

function matchesParts(a: ZonedParts, b: ZonedParts): boolean {
	return (
		a.year === b.year &&
		a.month === b.month &&
		a.day === b.day &&
		a.hour === b.hour &&
		a.minute === b.minute &&
		a.second === b.second
	);
}

/**
 * Convert a local wall-clock instant to UTC ms in `timezone`.
 * - Strictly rejects invalid calendar dates (e.g. Feb 30, Apr 31).
 * - Strictly rejects nonexistent DST spring-forward instants.
 * - For ambiguous DST fall-back instants, deterministically selects the FIRST (earlier UTC) occurrence.
 */
export function zonedWallClockToEpochMs(parts: ZonedParts, timezone: string): number {
	const calendarCheck = new Date(
		Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second),
	);
	if (
		calendarCheck.getUTCFullYear() !== parts.year ||
		calendarCheck.getUTCMonth() + 1 !== parts.month ||
		calendarCheck.getUTCDate() !== parts.day ||
		calendarCheck.getUTCHours() !== parts.hour ||
		calendarCheck.getUTCMinutes() !== parts.minute ||
		calendarCheck.getUTCSeconds() !== parts.second
	) {
		throw new Error(
			`Invalid calendar date/time: ${parts.year}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}.`,
		);
	}

	const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
	// Probe offsets before and after to reliably pick the earliest matching UTC instant on fall-back folds.
	const candidates = new Set<number>();
	for (const probeDelta of [-3_600_000, 0, 3_600_000, -7_200_000, 7_200_000]) {
		const offset = getOffsetMs(asUtc + probeDelta, timezone);
		candidates.add(asUtc - offset);
	}
	const matching = [...candidates]
		.filter((c) => matchesParts(getZonedParts(c, timezone), parts))
		.sort((a, b) => a - b);
	if (matching.length === 0) {
		throw new Error(
			`Nonexistent local time in timezone "${timezone}" (likely DST spring-forward gap): ${parts.year}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}.`,
		);
	}
	return matching[0]!;
}

export function parseOnceTargetMs(
	input: { at?: string | number; afterMs?: number; timezone: string },
	nowMs: number,
): number {
	const hasAt = input.at !== undefined && String(input.at).trim().length > 0;
	const hasAfter = input.afterMs !== undefined;
	if (hasAt === hasAfter) {
		throw new Error("Once schedule requires exactly one of 'at' or 'afterMs'.");
	}
	validateTimeZone(input.timezone);

	let targetMs: number;
	if (hasAfter) {
		const delay = input.afterMs!;
		if (typeof delay !== "number" || !Number.isFinite(delay) || delay <= 0) {
			throw new Error("afterMs must be a positive finite number of milliseconds.");
		}
		targetMs = Math.floor(nowMs + delay);
	} else if (typeof input.at === "number") {
		if (!Number.isFinite(input.at)) {
			throw new Error("Timestamp 'at' must be a finite epoch millisecond number.");
		}
		targetMs = Math.floor(input.at);
	} else {
		const raw = String(input.at).trim();
		if (/^\d+$/.test(raw)) {
			targetMs = Math.floor(Number(raw));
		} else {
			const wallMatch = WALL_CLOCK_RE.exec(raw);
			if (wallMatch) {
				targetMs = zonedWallClockToEpochMs(
					{
						year: Number(wallMatch[1]),
						month: Number(wallMatch[2]),
						day: Number(wallMatch[3]),
						hour: Number(wallMatch[4]),
						minute: Number(wallMatch[5]),
						second: wallMatch[6] ? Number(wallMatch[6]) : 0,
					},
					input.timezone,
				);
			} else if (EXPLICIT_OFFSET_RE.test(raw)) {
				const datePart = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(raw);
				if (datePart) {
					const check = new Date(
						Date.UTC(
							Number(datePart[1]),
							Number(datePart[2]) - 1,
							Number(datePart[3]),
							Number(datePart[4]),
							Number(datePart[5]),
							datePart[6] ? Number(datePart[6]) : 0,
						),
					);
					if (
						check.getUTCFullYear() !== Number(datePart[1]) ||
						check.getUTCMonth() + 1 !== Number(datePart[2]) ||
						check.getUTCDate() !== Number(datePart[3])
					) {
						throw new Error(`Invalid calendar date in 'at': "${raw}".`);
					}
				}
				const parsed = Date.parse(raw);
				if (Number.isNaN(parsed)) {
					throw new Error(`Invalid timestamp 'at': "${raw}".`);
				}
				targetMs = parsed;
			} else {
				throw new Error(
					`Invalid 'at' format: "${raw}". Use ISO-8601 with offset/Z, "YYYY-MM-DD HH:mm(:ss)?", or epoch ms.`,
				);
			}
		}
	}

	if (
		!Number.isSafeInteger(targetMs) ||
		Math.abs(targetMs) > MAX_DATE_MS ||
		Number.isNaN(new Date(targetMs).getTime())
	) {
		throw new Error("Resolved 'at' timestamp is out of valid Date range.");
	}
	// Verify timezone formatter accepts the resolved timestamp before persisting.
	formatZonedDateTime(targetMs, input.timezone);
	if (targetMs <= nowMs) {
		throw new Error("Once schedule target time must be strictly in the future.");
	}
	return targetMs;
}

export function normalizeCronExpression(expr: string): string {
	const fields = expr.trim().split(/\s+/);
	if (fields.length !== 5) {
		throw new Error(
			`Cron expression must have exactly 5 fields (min hour dom month dow); got ${fields.length} field(s): "${expr.trim()}".`,
		);
	}
	return fields.join(" ");
}

function matchesCronHourMinute(pattern: CronPattern, epochMs: number, timezone: string): boolean {
	const parts = getZonedParts(epochMs, timezone);
	return pattern.hour[parts.hour] === 1 && pattern.minute[parts.minute] === 1;
}

/**
 * Compute the next strictly-future cron slot using `croner@9.1.0` in pure calculation mode
 * (paused=true, no timers started).
 *
 * Clear DST policy:
 * - Spring-forward nonexistent local time (croner shifts +1h): SKIPPED when the shifted
 *   wall-clock hour/minute does not actually match the cron pattern.
 * - Fall-back repeated local time: fires ONCE (never repeats the same wall-clock key).
 */
export function computeNextCronRun(
	expr: string,
	timezone: string,
	afterMs: number,
	options: { skipWallClockKey?: string } = {},
): number | undefined {
	const normalized = normalizeCronExpression(expr);
	validateTimeZone(timezone);
	const pattern = new CronPattern(normalized, timezone);
	const cron = new Cron(normalized, { timezone, paused: true, legacyMode: true });
	try {
		let cursor = afterMs;
		for (let i = 0; i < MAX_DST_SKIP_ATTEMPTS; i++) {
			const nextDate = cron.nextRun(new Date(cursor));
			if (!nextDate) return undefined;
			const nextMs = nextDate.getTime();
			if (nextMs <= cursor) {
				// croner@9.1.0 resolves a DST fall-back wall-clock match to its FIRST UTC instant,
				// which lies in the past when `cursor` is inside the second pass of the fold.
				// Jump to the matching instant in the post-fold offset (at least +1m) to skip cleanly.
				const offsetDiff = getOffsetMs(nextMs, timezone) - getOffsetMs(cursor, timezone);
				cursor = offsetDiff > 0 ? Math.max(nextMs + offsetDiff, cursor + MINUTE_MS) : cursor + MINUTE_MS;
				continue;
			}
			// Skip croner's DST spring-forward shift when the shifted local hour/minute doesn't match the pattern.
			if (!matchesCronHourMinute(pattern, nextMs, timezone)) {
				cursor = nextMs;
				continue;
			}
			// Guarantee fall-back repeated wall-clock instants never fire twice.
			if (options.skipWallClockKey && wallClockKey(nextMs, timezone) === options.skipWallClockKey) {
				cursor = nextMs;
				continue;
			}
			return nextMs;
		}
		return undefined;
	} finally {
		cron.stop();
	}
}

export function validateCronExpression(
	expr: string,
	timezone: string,
	afterMs: number,
): { normalized: string; nextRunAtMs: number } {
	const normalized = normalizeCronExpression(expr);
	const nextRunAtMs = computeNextCronRun(normalized, timezone, afterMs);
	if (nextRunAtMs === undefined) {
		throw new Error(`Cron expression "${normalized}" has no reachable future run time in timezone "${timezone}".`);
	}
	return { normalized, nextRunAtMs };
}

/**
 * Bounded count of missed slots strictly in `(afterExclusiveMs, upToInclusiveMs]`.
 * Prevents looping over years of high-frequency cron minutes after long downtime.
 */
export function countMissedCronSlots(
	expr: string,
	timezone: string,
	firstDueMs: number,
	upToInclusiveMs: number,
	cap = DEFAULT_MAX_MISSED_SCAN,
): { count: number; truncated: boolean; firstMs: number; lastMs: number } {
	if (firstDueMs > upToInclusiveMs) {
		return { count: 0, truncated: false, firstMs: firstDueMs, lastMs: firstDueMs };
	}
	const normalized = normalizeCronExpression(expr);
	validateTimeZone(timezone);
	const pattern = new CronPattern(normalized, timezone);
	const cron = new Cron(normalized, { timezone, paused: true, legacyMode: true });
	try {
		let count = 1;
		let lastMs = firstDueMs;
		let lastKey = wallClockKey(firstDueMs, timezone);
		let cursor = firstDueMs;
		let truncated = false;
		const maxIters = Math.max(cap * 4, cap + MAX_DST_SKIP_ATTEMPTS * 2);
		let iters = 0;
		while (count < cap && iters < maxIters) {
			iters++;
			const nextDate = cron.nextRun(new Date(cursor));
			if (!nextDate) break;
			const nextMs = nextDate.getTime();
			if (nextMs <= cursor) {
				const offsetDiff = getOffsetMs(nextMs, timezone) - getOffsetMs(cursor, timezone);
				cursor = offsetDiff > 0 ? Math.max(nextMs + offsetDiff, cursor + MINUTE_MS) : cursor + MINUTE_MS;
				continue;
			}
			if (nextMs > upToInclusiveMs) break;
			if (!matchesCronHourMinute(pattern, nextMs, timezone)) {
				cursor = nextMs;
				continue;
			}
			const key = wallClockKey(nextMs, timezone);
			if (key === lastKey) {
				cursor = nextMs;
				continue;
			}
			count++;
			lastMs = nextMs;
			lastKey = key;
			cursor = nextMs;
		}
		if (count >= cap) {
			let probeCursor = cursor;
			for (let i = 0; i < MAX_DST_SKIP_ATTEMPTS; i++) {
				const extra = cron.nextRun(new Date(probeCursor));
				if (!extra) break;
				const extraMs = extra.getTime();
				if (extraMs <= probeCursor) {
					const offsetDiff = getOffsetMs(extraMs, timezone) - getOffsetMs(probeCursor, timezone);
					probeCursor =
						offsetDiff > 0 ? Math.max(extraMs + offsetDiff, probeCursor + MINUTE_MS) : probeCursor + MINUTE_MS;
					continue;
				}
				if (extraMs > upToInclusiveMs) break;
				if (!matchesCronHourMinute(pattern, extraMs, timezone)) {
					probeCursor = extraMs;
					continue;
				}
				if (wallClockKey(extraMs, timezone) === lastKey) {
					probeCursor = extraMs;
					continue;
				}
				truncated = true;
				break;
			}
		}
		return { count, truncated, firstMs: firstDueMs, lastMs };
	} finally {
		cron.stop();
	}
}
