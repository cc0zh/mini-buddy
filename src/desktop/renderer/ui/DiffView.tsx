import { Copy01Icon, TextWrapIcon, Tick01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { cn } from "@/lib/utils.ts";
import type { DiffLine } from "../../shared/contracts.ts";
import { AppIcon } from "./Icon.tsx";
import { inferLangFromPath, renderHighlightedLine } from "./syntaxHighlight.tsx";
import { useCopyFeedback } from "./useCopyFeedback.ts";

const COLLAPSE_AFTER_LINES = 14;
const DIFF_MODE_STORAGE_KEY = "mini-buddy:diff-view-mode";
const DIFF_WRAP_STORAGE_KEY = "mini-buddy:diff-wrap";

export type DiffViewMode = "unified" | "split";

function readStoredDiffMode(fallback: DiffViewMode): DiffViewMode {
	try {
		const raw = window.localStorage.getItem(DIFF_MODE_STORAGE_KEY);
		if (raw === "unified" || raw === "split") return raw;
	} catch {
		// ignore
	}
	return fallback;
}

function readStoredDiffWrap(): boolean | null {
	try {
		const raw = window.localStorage.getItem(DIFF_WRAP_STORAGE_KEY);
		if (raw === "true") return true;
		if (raw === "false") return false;
	} catch {
		// ignore
	}
	return null;
}

function persistDiffMode(mode: DiffViewMode): void {
	try {
		window.localStorage.setItem(DIFF_MODE_STORAGE_KEY, mode);
	} catch {
		// ignore
	}
}

function persistDiffWrap(wrap: boolean | null): void {
	try {
		if (wrap === null) window.localStorage.removeItem(DIFF_WRAP_STORAGE_KEY);
		else window.localStorage.setItem(DIFF_WRAP_STORAGE_KEY, wrap ? "true" : "false");
	} catch {
		// ignore
	}
}

export interface SplitDiffRow {
	rowKey: string;
	kind: "meta" | "pair";
	metaLine?: DiffLine;
	left?: DiffLine;
	right?: DiffLine;
}

export function buildSplitDiffRows(lines: readonly DiffLine[]): SplitDiffRow[] {
	const rows: SplitDiffRow[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (line.type === "meta" || line.type === "hunk") {
			rows.push({ rowKey: `m-${i}-${line.type}`, kind: "meta", metaLine: line });
			i += 1;
			continue;
		}
		if (line.type === "context") {
			rows.push({
				rowKey: `c-${i}-${line.oldLine ?? ""}-${line.newLine ?? ""}`,
				kind: "pair",
				left: line,
				right: line,
			});
			i += 1;
			continue;
		}
		// Pair contiguous del/add blocks side-by-side
		const blockStart = i;
		const dels: DiffLine[] = [];
		const adds: DiffLine[] = [];
		while (i < lines.length && (lines[i].type === "del" || lines[i].type === "add")) {
			if (lines[i].type === "del") dels.push(lines[i]);
			else adds.push(lines[i]);
			i += 1;
		}
		const maxLen = Math.max(dels.length, adds.length);
		for (let k = 0; k < maxLen; k += 1) {
			const left = dels[k];
			const right = adds[k];
			rows.push({
				rowKey: `p-${blockStart}-${k}-${left?.oldLine ?? ""}-${right?.newLine ?? ""}`,
				kind: "pair",
				left,
				right,
			});
		}
	}
	return rows;
}

function serializeDiffLines(lines: readonly DiffLine[]): string {
	return lines
		.map((l) => {
			if (l.type === "meta" || l.type === "hunk") return l.text;
			const sign = l.type === "add" ? "+" : l.type === "del" ? "-" : " ";
			return `${sign}${l.text}`;
		})
		.join("\n");
}

function inferLangFromDiff(lines: readonly DiffLine[], filePath?: string): string {
	const direct = inferLangFromPath(filePath);
	if (direct) return direct;
	for (const line of lines) {
		if (line.type === "meta" && (line.text.startsWith("+++ ") || line.text.startsWith("--- "))) {
			const candidate = line.text
				.slice(4)
				.trim()
				.replace(/^[ab]\//, "");
			const inferred = inferLangFromPath(candidate);
			if (inferred) return inferred;
		}
	}
	return "";
}

export function DiffView({
	lines,
	filePath,
	hideFileMeta = false,
	defaultExpanded = false,
	fillHeight = false,
	maxHeight,
	defaultViewMode = "unified",
}: {
	lines: DiffLine[];
	filePath?: string;
	hideFileMeta?: boolean;
	defaultExpanded?: boolean;
	fillHeight?: boolean;
	maxHeight?: string;
	defaultViewMode?: DiffViewMode;
}) {
	const visible = useMemo(
		() =>
			hideFileMeta
				? lines.filter((l) => !(l.type === "meta" && (l.text.startsWith("--- ") || l.text.startsWith("+++ "))))
				: lines,
		[lines, hideFileMeta],
	);
	const lang = useMemo(() => inferLangFromDiff(lines, filePath), [lines, filePath]);
	const [expanded, setExpanded] = useState(defaultExpanded || fillHeight);
	const [viewMode, setViewMode] = useState<DiffViewMode>(() => readStoredDiffMode(defaultViewMode));
	const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(() => readStoredDiffWrap());
	const wordWrap = wordWrapOverride ?? viewMode === "split";
	const { copied, copy } = useCopyFeedback();
	const canCollapse = !fillHeight && visible.length > COLLAPSE_AFTER_LINES;
	const shown = canCollapse && !expanded ? visible.slice(0, COLLAPSE_AFTER_LINES) : visible;
	const splitRows = useMemo(() => (viewMode === "split" ? buildSplitDiffRows(shown) : []), [viewMode, shown]);

	const addCount = visible.filter((l) => l.type === "add").length;
	const delCount = visible.filter((l) => l.type === "del").length;
	const changeTotal = addCount + delCount;
	const addRatio = changeTotal > 0 ? Math.round((addCount / changeTotal) * 100) : 0;

	return (
		<section
			className={cn(
				"k-diff-box overflow-hidden rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card font-mono text-[calc(var(--ui-px)-1.5px)]",
				fillHeight && "flex min-h-0 flex-1 flex-col",
			)}
			aria-label="文件变更对比"
			data-testid="diff-view"
			data-diff-mode={viewMode}
			data-diff-wrap={wordWrap ? "true" : "false"}
		>
			{visible.length > 0 && (
				<div
					className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border bg-[var(--code-head-bg)] px-2.5 py-1.5 tabular-nums"
					data-testid="diff-summary-bar"
				>
					<div className="inline-flex items-center gap-1.5">
						<span
							className="inline-flex h-[19px] items-center rounded-[4px] bg-[var(--diff-add-bg)] px-1.5 text-[11px] leading-none font-semibold tabular-nums text-[var(--diff-add-fg)]"
							data-testid="diff-add-count"
						>
							+{addCount}
						</span>
						<span
							className="inline-flex h-[19px] items-center rounded-[4px] bg-[var(--diff-del-bg)] px-1.5 text-[11px] leading-none font-semibold tabular-nums text-[var(--diff-del-fg)]"
							data-testid="diff-del-count"
						>
							-{delCount}
						</span>
						{changeTotal > 0 && (
							<span
								className="inline-flex h-[5px] w-11 overflow-hidden rounded-full bg-border"
								aria-hidden="true"
							>
								<span className="bg-success" style={{ width: `${addRatio}%` }} />
								<span className="bg-destructive" style={{ width: `${100 - addRatio}%` }} />
							</span>
						)}
					</div>
					<div className="ml-auto inline-flex items-center gap-1.5">
						<fieldset
							className="m-0 inline-flex items-center gap-0.5 rounded-[5px] border-[length:var(--border-width)] border-border bg-secondary p-[1.5px] font-sans"
							aria-label="差异视图模式"
						>
							<button
								type="button"
								className={cn(
									"inline-flex h-[19px] items-center rounded-[3.5px] px-1.5 text-[11px] font-medium transition-colors",
									viewMode === "unified"
										? "bg-card text-[var(--text-strong)] shadow-[0_1px_1px_rgba(0,0,0,0.06)]"
										: "text-[var(--text-secondary)] hover:text-[var(--text-strong)]",
								)}
								aria-pressed={viewMode === "unified"}
								data-testid="diff-mode-unified"
								onClick={() => {
									setViewMode("unified");
									persistDiffMode("unified");
									setWordWrapOverride(null);
									persistDiffWrap(null);
								}}
							>
								统一
							</button>
							<button
								type="button"
								className={cn(
									"inline-flex h-[19px] items-center rounded-[3.5px] px-1.5 text-[11px] font-medium transition-colors",
									viewMode === "split"
										? "bg-card text-[var(--text-strong)] shadow-[0_1px_1px_rgba(0,0,0,0.06)]"
										: "text-[var(--text-secondary)] hover:text-[var(--text-strong)]",
								)}
								aria-pressed={viewMode === "split"}
								data-testid="diff-mode-split"
								onClick={() => {
									setViewMode("split");
									persistDiffMode("split");
									setWordWrapOverride(null);
									persistDiffWrap(null);
								}}
							>
								分栏
							</button>
						</fieldset>
						<button
							type="button"
							className={cn(
								"inline-flex h-[21px] items-center gap-1 rounded-[4px] px-1.5 font-sans text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]",
								wordWrap && "bg-control-soft text-control hover:bg-control-soft hover:text-control",
							)}
							data-testid="diff-btn-wrap"
							aria-pressed={wordWrap}
							title={wordWrap ? "关闭自动换行" : "开启自动换行"}
							onClick={() => {
								const next = !wordWrap;
								setWordWrapOverride(next);
								persistDiffWrap(next);
							}}
						>
							<AppIcon icon={TextWrapIcon} size={12} />
							<span>换行</span>
						</button>
						{canCollapse && (
							<button
								type="button"
								className="rounded-[4px] px-1.5 py-0.5 font-sans text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
								onClick={() => setExpanded((v) => !v)}
							>
								{expanded ? "收起差异" : `展开全部 ${visible.length} 行`}
							</button>
						)}
						<button
							type="button"
							className="inline-flex h-[21px] items-center gap-1 rounded-[4px] px-1.5 font-sans text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-accent hover:text-[var(--text-strong)]"
							data-testid="btn-copy-diff"
							aria-label="复制差异"
							onClick={() => copy(serializeDiffLines(lines))}
						>
							<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={12} />
							<span>{copied ? "已复制" : "复制差异"}</span>
						</button>
					</div>
				</div>
			)}
			<div
				className={cn(
					"k-diff-scroll k-scroll-visible overflow-x-auto overflow-y-auto",
					fillHeight ? "min-h-0 flex-1" : !maxHeight && "max-h-[280px]",
				)}
				style={!fillHeight && maxHeight ? { maxHeight } : undefined}
			>
				{viewMode === "unified" ? (
					<div className={wordWrap ? "w-full" : "min-w-full w-max"} data-testid="diff-unified-rows">
						{shown.map((line, idx) => {
							if (line.type === "meta" || line.type === "hunk") {
								return (
									<div
										key={`${line.type}-${idx}`}
										className={cn(
											"flex items-baseline bg-[var(--diff-hunk-bg)] px-2.5 py-[3px] leading-[1.55] text-[var(--diff-hunk-fg)]",
											wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
										)}
									>
										{line.text}
									</div>
								);
							}
							const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
							return (
								<div
									key={`${line.type}-${idx}`}
									className={cn(
										"flex items-baseline px-2.5 py-px leading-[1.55]",
										wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
										line.type === "add" && "bg-[var(--diff-add-bg)] text-[var(--diff-add-fg)]",
										line.type === "del" && "bg-[var(--diff-del-bg)] text-[var(--diff-del-fg)]",
									)}
								>
									<span
										className="min-w-[3.5ch] shrink-0 pr-1.5 text-right tabular-nums text-muted-foreground select-none"
										data-gutter="old"
									>
										{line.oldLine ?? ""}
									</span>
									<span
										className="min-w-[3.5ch] shrink-0 pr-2 text-right tabular-nums text-muted-foreground select-none"
										data-gutter="new"
									>
										{line.newLine ?? ""}
									</span>
									<span className="w-3.5 shrink-0 select-none">{sign}</span>
									<span className="min-w-0 flex-1">{renderHighlightedLine(line.text, lang)}</span>
								</div>
							);
						})}
					</div>
				) : (
					<div className={wordWrap ? "min-w-[520px] w-full" : "min-w-full w-max"} data-testid="diff-split-rows">
						{splitRows.map((row) => {
							if (row.kind === "meta" && row.metaLine) {
								return (
									<div
										key={row.rowKey}
										className={cn(
											"flex items-baseline bg-[var(--diff-hunk-bg)] px-2.5 py-[3px] leading-[1.55] text-[var(--diff-hunk-fg)]",
											wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
										)}
									>
										{row.metaLine.text}
									</div>
								);
							}
							const left = row.left;
							const right = row.right;
							return (
								<div key={row.rowKey} className="grid grid-cols-2 leading-[1.55]">
									<div
										className={cn(
											"flex min-w-0 items-baseline border-r border-border/60 px-2 py-px",
											wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
											left?.type === "del" && "bg-[var(--diff-del-bg)] text-[var(--diff-del-fg)]",
											!left && "bg-secondary/40",
										)}
									>
										<span className="min-w-[3.5ch] shrink-0 pr-1.5 text-right tabular-nums text-muted-foreground select-none">
											{left?.oldLine ?? ""}
										</span>
										<span className="w-3 shrink-0 select-none">{left?.type === "del" ? "-" : " "}</span>
										<span className="min-w-0 flex-1">
											{left ? renderHighlightedLine(left.text, lang) : " "}
										</span>
									</div>
									<div
										className={cn(
											"flex min-w-0 items-baseline px-2 py-px",
											wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
											right?.type === "add" && "bg-[var(--diff-add-bg)] text-[var(--diff-add-fg)]",
											!right && "bg-secondary/40",
										)}
									>
										<span className="min-w-[3.5ch] shrink-0 pr-1.5 text-right tabular-nums text-muted-foreground select-none">
											{right?.newLine ?? ""}
										</span>
										<span className="w-3 shrink-0 select-none">{right?.type === "add" ? "+" : " "}</span>
										<span className="min-w-0 flex-1">
											{right ? renderHighlightedLine(right.text, lang) : " "}
										</span>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</section>
	);
}
