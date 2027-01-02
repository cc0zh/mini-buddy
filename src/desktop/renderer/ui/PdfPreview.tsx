import { ArrowDown02Icon, ArrowUp02Icon, Pdf01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import type { PdfPreviewPage } from "../../shared/contracts.ts";
import { AppIcon } from "./Icon.tsx";

interface PdfPreviewProps {
	pages: PdfPreviewPage[];
	totalPages: number;
	noText?: boolean;
	truncated?: boolean;
}

export function PdfPreview({ pages, totalPages, noText, truncated }: PdfPreviewProps) {
	const [viewMode, setViewMode] = useState<"all" | "single">("all");
	const [currentIdx, setCurrentIdx] = useState(0);
	const [query, setQuery] = useState("");

	const filteredPages = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return pages;
		return pages.filter((p) => p.text.toLowerCase().includes(q));
	}, [pages, query]);

	const safeIdx = Math.max(0, Math.min(currentIdx, Math.max(0, filteredPages.length - 1)));
	const visiblePages =
		viewMode === "single" ? (filteredPages[safeIdx] ? [filteredPages[safeIdx]!] : []) : filteredPages;

	return (
		<div className="flex flex-col gap-2.5" data-testid="pdf-preview">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="inline-flex items-center gap-1.5">
					<Badge variant="secondary" data-testid="pdf-page-summary">
						<AppIcon icon={Pdf01Icon} size={12.5} />
						<span>
							共 {totalPages} 页{pages.length < totalPages ? `（已载入前 ${pages.length} 页）` : ""}
						</span>
					</Badge>
				</div>
				<div className="inline-flex items-center gap-1.5">
					<div className="inline-flex items-center gap-0.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary p-[1.5px]">
						<button
							type="button"
							className={cn(
								"inline-flex h-5 items-center gap-1 rounded-[4px] px-[7px] text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
								viewMode === "all" &&
									"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
							)}
							onClick={() => setViewMode("all")}
						>
							全部
						</button>
						<button
							type="button"
							className={cn(
								"inline-flex h-5 items-center gap-1 rounded-[4px] px-[7px] text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
								viewMode === "single" &&
									"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
							)}
							onClick={() => setViewMode("single")}
						>
							单页
						</button>
					</div>
					{viewMode === "single" && filteredPages.length > 1 && (
						<div className="inline-flex items-center gap-1">
							<Button
								variant="ghost"
								size="icon-sm"
								className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
								aria-label="上一页"
								disabled={safeIdx <= 0}
								onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
							>
								<AppIcon icon={ArrowUp02Icon} size={13} />
							</Button>
							<span className="min-w-[38px] text-center text-[11.5px] tabular-nums text-[var(--text-secondary)]">
								{safeIdx + 1} / {filteredPages.length}
							</span>
							<Button
								variant="ghost"
								size="icon-sm"
								className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
								aria-label="下一页"
								disabled={safeIdx >= filteredPages.length - 1}
								onClick={() => setCurrentIdx((i) => Math.min(filteredPages.length - 1, i + 1))}
							>
								<AppIcon icon={ArrowDown02Icon} size={13} />
							</Button>
						</div>
					)}
				</div>
			</div>

			{!noText && pages.length > 0 && (
				<div className="flex items-center gap-1.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-[9px] py-[5px]">
					<AppIcon icon={Search01Icon} size={13} className="shrink-0 text-muted-foreground" />
					<input
						type="text"
						className="min-w-0 flex-1 border-0 bg-transparent text-[calc(var(--ui-px)-1px)] text-foreground outline-none placeholder:text-muted-foreground"
						placeholder="在已提取 PDF 文本中筛选…"
						aria-label="筛选 PDF 文本"
						value={query}
						onChange={(e) => {
							setQuery(e.target.value);
							setCurrentIdx(0);
						}}
					/>
				</div>
			)}

			{noText ? (
				<div className="flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-warning/25 bg-warning-soft px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45] text-[var(--text-strong)]">
					此 PDF 未检测到可提取文本层（可能为扫描件或纯图像文档，当前预览不含 OCR）。
				</div>
			) : visiblePages.length === 0 ? (
				<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
					未找到匹配的 PDF 页面内容。
				</div>
			) : (
				<div className="flex flex-col gap-2.5">
					{visiblePages.map((p) => (
						<article
							key={p.page}
							className="overflow-hidden rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-secondary"
							data-testid={`pdf-page-${p.page}`}
						>
							<header className="border-b-[length:var(--border-width)] border-border bg-card px-2.5 py-[5px] text-[11.5px] font-semibold text-[var(--text-secondary)]">
								第 {p.page} 页
							</header>
							<pre className="m-0 px-3 py-2.5 font-sans text-[calc(var(--ui-px)-0.5px)] leading-[1.6] break-words whitespace-pre-wrap text-foreground">
								{p.text || "（此页无可选中文本）"}
							</pre>
						</article>
					))}
				</div>
			)}

			{truncated && (
				<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
					PDF 内容较长，已按安全上限截断预览。
				</div>
			)}
		</div>
	);
}
