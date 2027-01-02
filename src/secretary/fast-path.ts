import path from "node:path";
import type { AgentTool } from "../engine/index.ts";
import type { RuntimeToolSpec } from "../runtime/index.ts";
import { createCalculateTool, createFileListTool, createFileReadTool } from "../tools/index.ts";

export interface SecretaryReadOnlyFastPathOptions {
	readRoots: readonly string[];
	writeRoots: readonly string[];
	enableCalculate?: boolean;
	maxFileReadBytes?: number;
	maxFileReadLines?: number;
	maxFileReadScanBytes?: number;
}

export const SECRETARY_FAST_PATH_DEFAULTS = {
	maxFileReadBytes: 8_192,
	maxFileReadLines: 120,
	maxFileReadScanBytes: 64 * 1024,
} as const;

export const SECRETARY_FAST_PATH_TOOL_NAMES = ["file_list", "file_read", "calculate"] as const;

function wrapSmallFileReadOnlyTool(baseTool: AgentTool<any, any>): AgentTool<any, any> {
	return {
		...baseTool,
		description:
			"快速只读查看已授权目录中的小型纯文本文件（受限于前 120 行 / 8KB，不支持 PDF 或图片；复杂检索、大文件或 PDF 请委派给 Worker）。",
		async execute(toolCallId, params, signal, onUpdate) {
			const rawPath =
				params && typeof params === "object" && typeof (params as { path?: unknown }).path === "string"
					? (params as { path: string }).path.trim()
					: "";
			const ext = path.extname(rawPath).toLowerCase();
			if (ext === ".pdf") {
				const err = {
					ok: false,
					code: "FAST_PATH_DELEGATE_REQUIRED",
					error: "秘书快速只读通道仅支持小型纯文本文件；PDF 解析与长文档分析请使用 session_create 委派给 Worker。",
				};
				return {
					content: [{ type: "text", text: JSON.stringify(err) }],
					details: err,
					isError: true,
				};
			}
			return baseTool.execute(toolCallId, params, signal, onUpdate);
		},
	};
}

/**
 * Create strictly bounded, zero-side-effect read-only fast-path tools for the Secretary
 * so trivial single-step lookups (small file reads, directory listings, basic calculations)
 * can be answered in 1 turn without spawning a Worker.
 *
 * Writes, patches, shell, code execution, web/network, and multi-step workflows are NEVER included.
 */
export function createSecretaryReadOnlyFastPathTools(opts: SecretaryReadOnlyFastPathOptions): RuntimeToolSpec[] {
	const specs: RuntimeToolSpec[] = [];
	const allRoots = [...opts.readRoots, ...opts.writeRoots];
	if (allRoots.length > 0) {
		specs.push({
			tool: createFileListTool({ readRoots: opts.readRoots, writeRoots: opts.writeRoots }),
			replay: "safe",
		});
		const boundedRead = createFileReadTool({
			allowedRoots: allRoots,
			limits: {
				maxOutputBytes: opts.maxFileReadBytes ?? SECRETARY_FAST_PATH_DEFAULTS.maxFileReadBytes,
				maxLines: opts.maxFileReadLines ?? SECRETARY_FAST_PATH_DEFAULTS.maxFileReadLines,
				maxScanBytes: opts.maxFileReadScanBytes ?? SECRETARY_FAST_PATH_DEFAULTS.maxFileReadScanBytes,
			},
			supportsImage: false,
		});
		specs.push({
			tool: wrapSmallFileReadOnlyTool(boundedRead),
			replay: "safe",
		});
	}
	if (opts.enableCalculate !== false) {
		specs.push({
			tool: createCalculateTool(),
			replay: "safe",
		});
	}
	return specs;
}
