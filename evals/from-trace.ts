/**
 * Export a sanitized regression YAML draft from a saved Runtime SQLite DB or JSONL trace.
 * Follows Bud's discipline: the draft records observed user inputs and tool replay stubs
 * with EMPTY expect/forbid/semantic criteria so the schema validator refuses to run it
 * until a human reviews the trace and adds explicit assertions.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sanitizeForDraft, sanitizeUnknownForDraft, type TrialEvidence } from "./evidence.ts";
import { dumpYaml, type YamlValue } from "./yaml.ts";

export interface TraceDraftOptions {
	id: string;
	evidence: TrialEvidence;
	suite?: string;
	family?: string;
}

export function buildDraftFromEvidence(opts: TraceDraftOptions): Record<string, YamlValue> {
	const replay: YamlValue[] = opts.evidence.tools.map((t) => ({
		name: t.toolName,
		arguments: (sanitizeUnknownForDraft(t.argsSummary ?? {}) ?? {}) as YamlValue,
		result: sanitizeForDraft(t.resultText ?? "", undefined),
	}));

	const turns: YamlValue[] = opts.evidence.userInputs.map((u) => {
		const rec: Record<string, YamlValue> = { user: sanitizeForDraft(u.text) };
		if (u.steer) rec.steer = sanitizeForDraft(u.steer);
		return rec;
	});

	if (turns.length === 0) {
		throw new Error("Cannot export draft: trace contains no user inputs.");
	}

	return {
		id: opts.id.replace(/[^a-z0-9_-]/gi, "-").toLowerCase(),
		version: 1,
		suite: opts.suite ?? "trace",
		split: "tune",
		category: "regression",
		meta: {
			family: opts.family ?? "trace-draft",
			notes: "由脱敏轨迹自动导出，运行前请人工复核输入/素材并补充 expect/forbid/semantic 判据。",
		},
		turns,
		fixtures: {
			clock: new Date(opts.evidence.startedAtMs || Date.now()).toISOString(),
			replay,
		},
		ownerPolicy: {
			default: "deny",
			rules: [],
		},
		expect: [],
		forbid: [],
	};
}

export function exportDraftFromSqlite(dbPath: string, sessionId: string, id?: string): Record<string, YamlValue> {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const runs = db
			.prepare("SELECT id, prompt_text, input_kind, created_at FROM runs WHERE session_id = ? ORDER BY created_at ASC")
			.all(sessionId) as Array<{ id: string; prompt_text: string; input_kind: string; created_at: number }>;
		const userTurns = runs.filter((r) => r.input_kind === "user");
		if (userTurns.length === 0) {
			throw new Error(`No user runs found in session "${sessionId}".`);
		}
		const tools = db
			.prepare(
				"SELECT tool_name, args_summary_json, status, is_error, error_summary FROM tool_executions WHERE session_id = ? ORDER BY created_at ASC",
			)
			.all(sessionId) as Array<{
			tool_name: string;
			args_summary_json: string | null;
			status: string;
			is_error: number;
			error_summary: string | null;
		}>;

		const replay: YamlValue[] = tools.map((t) => {
			let parsedArgs: YamlValue = {};
			if (t.args_summary_json) {
				try {
					parsedArgs = sanitizeUnknownForDraft(JSON.parse(t.args_summary_json)) as YamlValue;
				} catch {
					parsedArgs = sanitizeForDraft(t.args_summary_json);
				}
			}
			return {
				name: t.tool_name,
				arguments: parsedArgs,
				result: t.is_error ? sanitizeForDraft(t.error_summary ?? "ERROR") : t.status,
			};
		});

		const draftId = (id ?? `trace-${sessionId}`).replace(/[^a-z0-9_-]/gi, "-").toLowerCase();
		return {
			id: draftId,
			version: 1,
			suite: "trace",
			split: "tune",
			category: "regression",
			meta: {
				family: "trace-draft",
				notes: "由脱敏 SQLite 轨迹自动导出，运行前请人工复核输入/素材并补充 expect/forbid/semantic 判据。",
			},
			turns: userTurns.map((u) => ({ user: sanitizeForDraft(u.prompt_text) })),
			fixtures: {
				clock: new Date(userTurns[0].created_at).toISOString(),
				replay,
			},
			ownerPolicy: {
				default: "deny",
				rules: [],
			},
			expect: [],
			forbid: [],
		};
	} finally {
		db.close();
	}
}

export function writeDraftFile(draft: Record<string, YamlValue>, outputPath: string): void {
	if (fs.existsSync(outputPath)) {
		throw new Error(`Refusing to overwrite existing draft file: ${outputPath}`);
	}
	fs.mkdirSync(path.dirname(outputPath), { recursive: true });
	fs.writeFileSync(outputPath, dumpYaml(draft), { encoding: "utf8", flag: "wx", mode: 0o600 });
}

function parseArgs(argv: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith("--") && argv[i + 1] !== undefined) {
			out[a.slice(2)] = argv[++i];
		}
	}
	return out;
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("from-trace.ts")) {
	const args = parseArgs(process.argv.slice(2));
	if (!args.output || (!args.traces && !(args.db && args.session))) {
		console.error(
			"Usage: node evals/from-trace.ts --traces <traces.jsonl> --task-id <id> --output <draft.yaml>\n   or: node evals/from-trace.ts --db <runtime.sqlite> --session <sessionId> --output <draft.yaml>",
		);
		process.exit(1);
	}
	let draft: Record<string, YamlValue>;
	if (args.traces) {
		const lines = fs
			.readFileSync(path.resolve(args.traces), "utf8")
			.split(/\r?\n/)
			.filter((l) => l.trim());
		const parsed = lines.map((l) => JSON.parse(l) as { taskId: string; index: number; evidence: TrialEvidence });
		const match = parsed.find((p) => !args["task-id"] || p.taskId === args["task-id"]);
		if (!match) throw new Error(`Trace for task "${args["task-id"]}" not found.`);
		draft = buildDraftFromEvidence({ id: args.id ?? `trace-${match.taskId}`, evidence: match.evidence });
	} else {
		draft = exportDraftFromSqlite(path.resolve(args.db), args.session, args.id);
	}
	writeDraftFile(draft, path.resolve(args.output));
	console.log(`Sanitized draft written to ${path.resolve(args.output)}. Review and add grading criteria before running.`);
}
