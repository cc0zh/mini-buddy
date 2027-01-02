import { Copy01Icon, Tick01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { cn } from "@/lib/utils.ts";
import type { DiffLine } from "../../shared/contracts.ts";
import { AppIcon } from "./Icon.tsx";
import { useCopyFeedback } from "./useCopyFeedback.ts";

const COLLAPSE_AFTER_LINES = 14;

function serializeDiffLines(lines: readonly DiffLine[]): string {
	return lines
		.map((l) => {
			if (l.type === "meta" || l.type === "hunk") return l.text;
			const sign = l.type === "add" ? "+" : l.type === "del" ? "-" : " ";
			return `${sign}${l.text}`;
		})
		.join("\n");
}

export function DiffView({
	lines,
	hideFileMeta = false,
	defaultExpanded = false,
}: {
	lines: DiffLine[];
	hideFileMeta?: boolean;
	defaultExpanded?: boolean;
}) {
	const visible = useMemo(
		() =>
			hideFileMeta
				? lines.filter((l) => !(l.type === "meta" && (l.text.startsWith("--- ") || l.text.startsWith("+++ "))))
				: lines,
		[lines, hideFileMeta],
	);
	const [expanded, setExpanded] = useState(defaultExpanded);
	const { copied, copy } = useCopyFeedback();
	const canCollapse = visible.length > COLLAPSE_AFTER_LINES;
	const shown = canCollapse && !expanded ? visible.slice(0, COLLAPSE_AFTER_LINES) : visible;

	const addCount = visible.filter((l) => l.type === "add").length;
	const delCount = visible.filter((l) => l.type === "del").length;
	const changeTotal = addCount + delCount;
	const addRatio = changeTotal > 0 ? Math.round((addCount / changeTotal) * 100) : 0;

	return (
		<section
			className="k-diff-box overflow-hidden rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card font-mono text-[calc(var(--ui-px)-1.5px)]"
			aria-label="文件变更对比"
			data-testid="diff-view"
		>
			{visible.length > 0 && (
				<div
					className="flex flex-wrap items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border bg-[var(--code-head-bg)] px-2.5 py-1.5 tabular-nums"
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
			<div className="k-diff-scroll max-h-[280px] overflow-x-auto overflow-y-auto">
				{shown.map((line, idx) => {
					if (line.type === "meta" || line.type === "hunk") {
						return (
							<div
								key={`${line.type}-${idx}`}
								className="flex items-baseline bg-[var(--diff-hunk-bg)] px-2.5 py-[3px] leading-[1.55] whitespace-pre text-[var(--diff-hunk-fg)]"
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
								"flex items-baseline px-2.5 py-px leading-[1.55] whitespace-pre",
								line.type === "add" && "bg-[var(--diff-add-bg)] text-[var(--diff-add-fg)]",
								line.type === "del" && "bg-[var(--diff-del-bg)] text-[var(--diff-del-fg)]",
							)}
						>
							<span className="w-[34px] shrink-0 pr-2 text-right tabular-nums text-muted-foreground select-none">
								{line.oldLine ?? line.newLine ?? ""}
							</span>
							<span className="w-3.5 shrink-0 select-none">{sign}</span>
							<span className="flex-1">{line.text || " "}</span>
						</div>
					);
				})}
			</div>
		</section>
	);
}
