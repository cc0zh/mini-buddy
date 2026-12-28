import type { DiffLine } from "../shared/contracts.ts";

const HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

export function parseUnifiedDiffLines(diffText: string): DiffLine[] {
	const lines = diffText.split(/\r?\n/);
	const out: DiffLine[] = [];
	let oldLine = 0;
	let newLine = 0;
	let inHunk = false;

	for (const line of lines) {
		if (line.startsWith("--- ") || line.startsWith("+++ ")) {
			out.push({ type: "meta", text: line });
			continue;
		}
		const hunk = HUNK_RE.exec(line);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			inHunk = true;
			out.push({ type: "hunk", text: line });
			continue;
		}
		if (!inHunk) {
			if (line.length > 0) out.push({ type: "meta", text: line });
			continue;
		}
		if (line.startsWith("+")) {
			out.push({ type: "add", newLine: newLine++, text: line.slice(1) });
		} else if (line.startsWith("-")) {
			out.push({ type: "del", oldLine: oldLine++, text: line.slice(1) });
		} else if (line.startsWith(" ")) {
			out.push({ type: "context", oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
		} else {
			out.push({ type: "meta", text: line });
		}
	}
	return out;
}

export function extractApprovalPreview(
	prompt: string,
	toolName: string,
	argsSummary: unknown,
): {
	targetPath?: string;
	previewText?: string;
	diffLines?: DiffLine[];
	isTruncated?: boolean;
	warning?: string;
	blocked?: boolean;
} {
	const argsObj =
		typeof argsSummary === "object" && argsSummary !== null ? (argsSummary as Record<string, unknown>) : undefined;
	let targetPath = typeof argsObj?.path === "string" ? argsObj.path : undefined;

	if (!targetPath) {
		const targetMatch = /^Target:\s+(.+?)(?:\s+\(\d+\s+bytes\))?$/m.exec(prompt);
		if (targetMatch) targetPath = targetMatch[1].trim();
		const patchMatch = /^Approve file_patch on\s+(.+?)\s+\(/m.exec(prompt);
		if (!targetPath && patchMatch) targetPath = patchMatch[1].trim();
	}

	const isTruncated = /\[(?:diff )?truncated/i.test(prompt);
	let warning: string | undefined;
	let blocked = false;
	if (/VERSION MISMATCH/i.test(prompt)) {
		warning = "文件在你确认前已被外部修改，本次变更已阻止覆盖。请先拒绝，让助手重新读取最新文件后再修改。";
		blocked = true;
	} else if (/\((?:BLOCKED|WILL FAIL):/i.test(prompt)) {
		warning = "检测到目标文件或权限校验未通过，无法直接执行。请拒绝后让助手重新核对。";
		blocked = true;
	}

	if (toolName === "file_write") {
		const marker = "--- preview ---\n";
		const idx = prompt.indexOf(marker);
		const previewText = idx >= 0 ? prompt.slice(idx + marker.length) : prompt;
		return { targetPath, previewText, isTruncated, ...(warning ? { warning, blocked } : {}) };
	}

	if (toolName === "file_patch") {
		const diffIdx = prompt.indexOf("--- a/");
		if (diffIdx >= 0) {
			const diffText = prompt.slice(diffIdx);
			return {
				targetPath,
				diffLines: parseUnifiedDiffLines(diffText),
				isTruncated,
				...(warning ? { warning, blocked } : {}),
			};
		}
		return { targetPath, previewText: prompt, isTruncated, ...(warning ? { warning, blocked } : {}) };
	}

	return { targetPath, previewText: prompt, isTruncated, ...(warning ? { warning, blocked } : {}) };
}
