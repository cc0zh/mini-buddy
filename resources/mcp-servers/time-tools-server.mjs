#!/usr/bin/env node
/**
 * Built-in read-only local stdio MCP server: time-tools
 *
 * Implements standard MCP JSON-RPC 2.0 over newline-delimited stdio with zero
 * network access, zero filesystem writes, zero shell execution, and zero
 * external dependencies (runs on Node >=22.19 and Electron with ELECTRON_RUN_AS_NODE=1).
 *
 * Tools:
 *   - convert_time: Convert an explicit local/ISO datetime between IANA timezones.
 *   - compare_timezones: Compute overlapping working-hour windows across 2-4 IANA timezones.
 *   - resolve_relative_date: Resolve an explicit calendar date + day offset in an IANA timezone.
 */
import readline from "node:readline";

const SERVER_INFO = {
	name: "mini-buddy-time-tools",
	version: "1.0.0",
};

const SUPPORTED_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);

const TOOLS = [
	{
		name: "convert_time",
		description:
			"Convert an explicit date-time between two IANA timezones using the system ICU database. Returns local time, UTC offset, DST status, weekday, and day difference.",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		inputSchema: {
			type: "object",
			properties: {
				dateTime: {
					type: "string",
					description: "Explicit date-time, e.g. '2026-06-15 15:00' or '2026-06-15T15:00' or ISO with offset/Z.",
				},
				fromTimezone: {
					type: "string",
					description: "Source IANA timezone, e.g. 'Asia/Shanghai', 'America/Los_Angeles', 'Europe/London'.",
				},
				toTimezone: {
					type: "string",
					description: "Target IANA timezone, e.g. 'America/Los_Angeles', 'Asia/Tokyo', 'UTC'.",
				},
			},
			required: ["dateTime", "fromTimezone", "toTimezone"],
			additionalProperties: false,
		},
	},
	{
		name: "compare_timezones",
		description:
			"Find overlapping working-hour slots on a specific calendar date across 2 to 4 IANA timezones.",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		inputSchema: {
			type: "object",
			properties: {
				date: {
					type: "string",
					description: "Calendar date in YYYY-MM-DD format.",
				},
				timezones: {
					type: "array",
					items: { type: "string" },
					minItems: 2,
					maxItems: 4,
					description: "2 to 4 IANA timezone identifiers. The first timezone defines the reference calendar date.",
				},
				workStartHour: {
					type: "integer",
					minimum: 0,
					maximum: 23,
					description: "Inclusive local workday start hour (default 9).",
				},
				workEndHour: {
					type: "integer",
					minimum: 1,
					maximum: 24,
					description: "Exclusive local workday end hour (default 18).",
				},
			},
			required: ["date", "timezones"],
			additionalProperties: false,
		},
	},
	{
		name: "resolve_relative_date",
		description: "Add or subtract whole calendar days from an explicit YYYY-MM-DD anchor date and return weekday and ISO week.",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		inputSchema: {
			type: "object",
			properties: {
				anchorDate: {
					type: "string",
					description: "Anchor date in YYYY-MM-DD format.",
				},
				offsetDays: {
					type: "integer",
					minimum: -3650,
					maximum: 3650,
					description: "Integer day offset (positive for future, negative for past).",
				},
				timezone: {
					type: "string",
					description: "Optional IANA timezone label (default 'UTC').",
				},
			},
			required: ["anchorDate", "offsetDays"],
			additionalProperties: false,
		},
	},
];

function assertValidTimeZone(tz) {
	if (typeof tz !== "string" || !tz.trim()) {
		throw new Error("Timezone must be a non-empty IANA timezone identifier.");
	}
	const trimmed = tz.trim();
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
		return trimmed;
	} catch {
		throw new Error(`Invalid IANA timezone: "${trimmed}".`);
	}
}

function getParts(instantMs, timeZone) {
	const fmt = new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		weekday: "short",
		hourCycle: "h23",
	});
	const out = {};
	for (const p of fmt.formatToParts(new Date(instantMs))) {
		if (p.type !== "literal") out[p.type] = p.value;
	}
	const year = Number(out.year);
	const month = Number(out.month);
	const day = Number(out.day);
	const hour = Number(out.hour === "24" ? "0" : out.hour);
	const minute = Number(out.minute);
	const second = Number(out.second);
	return { year, month, day, hour, minute, second, weekday: out.weekday };
}

function getOffsetMinutes(instantMs, timeZone) {
	const p = getParts(instantMs, timeZone);
	const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
	return Math.round((asUtc - Math.floor(instantMs / 1000) * 1000) / 60_000);
}

function formatOffset(offsetMinutes) {
	const sign = offsetMinutes >= 0 ? "+" : "-";
	const abs = Math.abs(offsetMinutes);
	const hh = String(Math.floor(abs / 60)).padStart(2, "0");
	const mm = String(abs % 60).padStart(2, "0");
	return `UTC${sign}${hh}:${mm}`;
}

function isDstAt(instantMs, timeZone) {
	const p = getParts(instantMs, timeZone);
	const jan = getOffsetMinutes(Date.UTC(p.year, 0, 1, 12, 0, 0), timeZone);
	const jul = getOffsetMinutes(Date.UTC(p.year, 6, 1, 12, 0, 0), timeZone);
	if (jan === jul) return false;
	const cur = getOffsetMinutes(instantMs, timeZone);
	return cur > Math.min(jan, jul);
}

function wallTimeToUtcMs(y, m, d, hh, mm, ss, timeZone) {
	const naiveUtc = Date.UTC(y, m - 1, d, hh, mm, ss);
	let guess = naiveUtc;
	for (let i = 0; i < 4; i++) {
		const offsetMin = getOffsetMinutes(guess, timeZone);
		const next = naiveUtc - offsetMin * 60_000;
		if (next === guess) break;
		guess = next;
	}
	const check = getParts(guess, timeZone);
	const exactMatch =
		check.year === y &&
		check.month === m &&
		check.day === d &&
		check.hour === hh &&
		check.minute === mm;
	return { utcMs: guess, exactMatch };
}

function pad2(n) {
	return String(n).padStart(2, "0");
}

function fmtDate(p) {
	return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

function fmtDateTime(p) {
	return `${fmtDate(p)} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

const WEEKDAY_ZH = { Sun: "周日", Mon: "周一", Tue: "周二", Wed: "周三", Thu: "周四", Fri: "周五", Sat: "周六" };

function parseExplicitDate(raw) {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw ?? "").trim());
	if (!m) throw new Error(`Invalid date "${raw}": expected YYYY-MM-DD.`);
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	const dt = new Date(Date.UTC(y, mo - 1, d));
	if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
		throw new Error(`Invalid calendar date: "${raw}".`);
	}
	return { year: y, month: mo, day: d };
}

function getIsoWeek(year, month, day) {
	const dt = new Date(Date.UTC(year, month - 1, day));
	const dow = dt.getUTCDay() || 7;
	dt.setUTCDate(dt.getUTCDate() + 4 - dow);
	const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
	const weekNo = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
	return `${dt.getUTCFullYear()}-W${pad2(weekNo)}`;
}

function dayNumber(p) {
	return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / 86_400_000);
}

function handleConvertTime(args) {
	const fromTz = assertValidTimeZone(args?.fromTimezone);
	const toTz = assertValidTimeZone(args?.toTimezone);
	const rawDt = String(args?.dateTime ?? "").trim();
	if (!rawDt) throw new Error("dateTime is required.");

	let utcMs;
	let note;
	const hasExplicitOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(rawDt);
	if (hasExplicitOffset) {
		const parsed = Date.parse(rawDt);
		if (!Number.isFinite(parsed)) throw new Error(`Invalid ISO dateTime: "${rawDt}".`);
		utcMs = parsed;
	} else {
		const m = /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(rawDt);
		if (!m) throw new Error(`Invalid dateTime "${rawDt}": expected YYYY-MM-DD HH:mm or ISO-8601.`);
		const [, ys, mos, ds, hs, mis, ss] = m;
		const y = Number(ys);
		const mo = Number(mos);
		const d = Number(ds);
		const hh = Number(hs);
		const mm = Number(mis);
		const sec = ss ? Number(ss) : 0;
		const checkDate = new Date(Date.UTC(y, mo - 1, d));
		if (checkDate.getUTCFullYear() !== y || checkDate.getUTCMonth() !== mo - 1 || checkDate.getUTCDate() !== d) {
			throw new Error(`Invalid calendar date in "${rawDt}".`);
		}
		if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || sec < 0 || sec > 59) {
			throw new Error(`Invalid clock time in "${rawDt}".`);
		}
		const resolved = wallTimeToUtcMs(y, mo, d, hh, mm, sec, fromTz);
		utcMs = resolved.utcMs;
		if (!resolved.exactMatch) {
			note = "Source local time falls in a DST spring-forward gap; adjusted to the nearest valid instant.";
		}
	}

	const fromParts = getParts(utcMs, fromTz);
	const toParts = getParts(utcMs, toTz);
	const fromOff = getOffsetMinutes(utcMs, fromTz);
	const toOff = getOffsetMinutes(utcMs, toTz);
	const diffDays = dayNumber(toParts) - dayNumber(fromParts);
	const dayDeltaLabel = diffDays === 0 ? "同日" : diffDays > 0 ? `+${diffDays}天` : `${diffDays}天`;

	const result = {
		source: {
			timezone: fromTz,
			localTime: fmtDateTime(fromParts),
			weekday: WEEKDAY_ZH[fromParts.weekday] ?? fromParts.weekday,
			utcOffset: formatOffset(fromOff),
			isDst: isDstAt(utcMs, fromTz),
		},
		target: {
			timezone: toTz,
			localTime: fmtDateTime(toParts),
			weekday: WEEKDAY_ZH[toParts.weekday] ?? toParts.weekday,
			utcOffset: formatOffset(toOff),
			isDst: isDstAt(utcMs, toTz),
			dayDelta: dayDeltaLabel,
		},
		utcIso: new Date(utcMs).toISOString(),
		offsetDiffHours: Number(((toOff - fromOff) / 60).toFixed(2)),
		...(note ? { note } : {}),
	};
	return {
		content: [
			{
				type: "text",
				text: `${result.source.localTime} (${fromTz}, ${result.source.utcOffset}, ${result.source.weekday}${result.source.isDst ? ", DST" : ""}) -> ${result.target.localTime} (${toTz}, ${result.target.utcOffset}, ${result.target.weekday}${result.target.isDst ? ", DST" : ""}, ${dayDeltaLabel}) | UTC: ${result.utcIso}`,
			},
		],
		structuredContent: result,
	};
}

function handleCompareTimezones(args) {
	const d = parseExplicitDate(args?.date);
	if (!Array.isArray(args?.timezones) || args.timezones.length < 2 || args.timezones.length > 4) {
		throw new Error("timezones must be an array of 2 to 4 IANA timezone identifiers.");
	}
	const zones = args.timezones.map(assertValidTimeZone);
	const workStart = args?.workStartHour === undefined ? 9 : Number(args.workStartHour);
	const workEnd = args?.workEndHour === undefined ? 18 : Number(args.workEndHour);
	if (!Number.isInteger(workStart) || !Number.isInteger(workEnd) || workStart < 0 || workEnd > 24 || workStart >= workEnd) {
		throw new Error("Invalid working hours: require integers with 0 <= workStartHour < workEndHour <= 24.");
	}

	const refTz = zones[0];
	const startOfRefDay = wallTimeToUtcMs(d.year, d.month, d.day, 0, 0, 0, refTz).utcMs;
	const slots = [];
	for (let step = 0; step < 48; step++) {
		const instant = startOfRefDay + step * 30 * 60_000;
		const okAll = zones.every((tz) => {
			const p = getParts(instant, tz);
			const hourFrac = p.hour + p.minute / 60;
			return hourFrac >= workStart && hourFrac < workEnd;
		});
		if (okAll) slots.push(instant);
	}

	const windows = [];
	for (const t of slots) {
		const prev = windows[windows.length - 1];
		if (prev && prev.endMs === t) {
			prev.endMs = t + 30 * 60_000;
		} else {
			windows.push({ startMs: t, endMs: t + 30 * 60_000 });
		}
	}

	const formattedWindows = windows.map((w) => {
		const byTimezone = {};
		for (const tz of zones) {
			const s = getParts(w.startMs, tz);
			const e = getParts(w.endMs, tz);
			byTimezone[tz] = `${fmtDateTime(s)} - ${pad2(e.hour)}:${pad2(e.minute)} (${formatOffset(getOffsetMinutes(w.startMs, tz))})`;
		}
		return {
			utc: `${new Date(w.startMs).toISOString().slice(11, 16)}-${new Date(w.endMs).toISOString().slice(11, 16)}Z`,
			durationHours: (w.endMs - w.startMs) / 3_600_000,
			byTimezone,
		};
	});

	const payload = {
		date: `${d.year}-${pad2(d.month)}-${pad2(d.day)}`,
		referenceTimezone: refTz,
		workingHours: `${pad2(workStart)}:00-${pad2(workEnd)}:00`,
		overlapCount: formattedWindows.length,
		windows: formattedWindows,
	};
	const summary =
		formattedWindows.length === 0
			? `在 ${payload.date}（参考 ${refTz}）的工作时段 ${payload.workingHours} 内，${zones.join("、")} 无共同重叠窗口。`
			: `在 ${payload.date}（${zones.join(" / ")}，工作时段 ${payload.workingHours}）找到 ${formattedWindows.length} 个重叠窗口：\n` +
				formattedWindows
					.map((w) =>
						Object.entries(w.byTimezone)
							.map(([tz, span]) => `${tz}: ${span}`)
							.join(" | "),
					)
					.join("\n");
	return {
		content: [{ type: "text", text: summary }],
		structuredContent: payload,
	};
}

function handleResolveRelativeDate(args) {
	const d = parseExplicitDate(args?.anchorDate);
	const offsetDays = Number(args?.offsetDays);
	if (!Number.isInteger(offsetDays) || offsetDays < -3650 || offsetDays > 3650) {
		throw new Error("offsetDays must be an integer between -3650 and 3650.");
	}
	const tz = args?.timezone ? assertValidTimeZone(args.timezone) : "UTC";
	const targetUtc = new Date(Date.UTC(d.year, d.month - 1, d.day + offsetDays, 12, 0, 0));
	const p = getParts(targetUtc.getTime(), tz);
	const targetDate = fmtDate(p);
	const payload = {
		anchorDate: `${d.year}-${pad2(d.month)}-${pad2(d.day)}`,
		offsetDays,
		timezone: tz,
		targetDate,
		weekday: WEEKDAY_ZH[p.weekday] ?? p.weekday,
		isoWeek: getIsoWeek(p.year, p.month, p.day),
	};
	return {
		content: [
			{
				type: "text",
				text: `${payload.anchorDate} ${offsetDays >= 0 ? `+${offsetDays}` : offsetDays} 天 = ${payload.targetDate}（${payload.weekday}，${payload.isoWeek}，${tz}）`,
			},
		],
		structuredContent: payload,
	};
}

function send(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handleRequest(req) {
	const { id, method, params } = req;
	if (method === "initialize") {
		const requested = params?.protocolVersion;
		const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : "2025-03-26";
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion,
				capabilities: { tools: { listChanged: false } },
				serverInfo: SERVER_INFO,
				instructions: "Read-only timezone and calendar calculation helper. All calculations are deterministic via ICU.",
			},
		});
		return;
	}
	if (method === "ping") {
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}
	if (method === "tools/list") {
		send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
		return;
	}
	if (method === "tools/call") {
		const name = params?.name;
		const args = params?.arguments ?? {};
		try {
			let result;
			if (name === "convert_time") result = handleConvertTime(args);
			else if (name === "compare_timezones") result = handleCompareTimezones(args);
			else if (name === "resolve_relative_date") result = handleResolveRelativeDate(args);
			else {
				send({
					jsonrpc: "2.0",
					id,
					result: {
						isError: true,
						content: [{ type: "text", text: `Unknown tool: ${String(name)}` }],
					},
				});
				return;
			}
			send({ jsonrpc: "2.0", id, result });
		} catch (err) {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					isError: true,
					content: [{ type: "text", text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
				},
			});
		}
		return;
	}
	send({
		jsonrpc: "2.0",
		id,
		error: { code: -32601, message: `Method not found: ${String(method)}` },
	});
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg;
	try {
		msg = JSON.parse(trimmed);
	} catch {
		return;
	}
	if (!msg || typeof msg !== "object") return;
	if (msg.id === undefined || msg.id === null) return; // notification
	handleRequest(msg);
});
rl.on("close", () => {
	process.exit(0);
});
