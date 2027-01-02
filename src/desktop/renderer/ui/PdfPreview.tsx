import { ArrowDown02Icon, ArrowUp02Icon, Pdf01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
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
		<div className="k-pdf-preview" data-testid="pdf-preview">
			<div className="k-preview-toolbar">
				<div className="k-preview-toolbar-left">
					<span className="k-badge is-neutral" data-testid="pdf-page-summary">
						<AppIcon icon={Pdf01Icon} size={12.5} />
						<span>
							共 {totalPages} 页{pages.length < totalPages ? `（已载入前 ${pages.length} 页）` : ""}
						</span>
					</span>
				</div>
				<div className="k-preview-toolbar-right">
					<div className="k-segmented is-compact">
						<button
							type="button"
							className={`k-seg-btn${viewMode === "all" ? " is-active" : ""}`}
							onClick={() => setViewMode("all")}
						>
							全部
						</button>
						<button
							type="button"
							className={`k-seg-btn${viewMode === "single" ? " is-active" : ""}`}
							onClick={() => setViewMode("single")}
						>
							单页
						</button>
					</div>
					{viewMode === "single" && filteredPages.length > 1 && (
						<div className="k-pdf-pager">
							<button
								type="button"
								className="k-icon-btn"
								aria-label="上一页"
								disabled={safeIdx <= 0}
								onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
							>
								<AppIcon icon={ArrowUp02Icon} size={13} />
							</button>
							<span className="k-pdf-page-pos">
								{safeIdx + 1} / {filteredPages.length}
							</span>
							<button
								type="button"
								className="k-icon-btn"
								aria-label="下一页"
								disabled={safeIdx >= filteredPages.length - 1}
								onClick={() => setCurrentIdx((i) => Math.min(filteredPages.length - 1, i + 1))}
							>
								<AppIcon icon={ArrowDown02Icon} size={13} />
							</button>
						</div>
					)}
				</div>
			</div>

			{!noText && pages.length > 0 && (
				<div className="k-preview-search">
					<AppIcon icon={Search01Icon} size={13} className="k-tone-muted k-shrink-0" />
					<input
						type="text"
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
				<div className="k-alert-strip is-warn">
					此 PDF 未检测到可提取文本层（可能为扫描件或纯图像文档，当前预览不含 OCR）。
				</div>
			) : visiblePages.length === 0 ? (
				<div className="k-empty-inline">未找到匹配的 PDF 页面内容。</div>
			) : (
				<div className="k-pdf-pages">
					{visiblePages.map((p) => (
						<article key={p.page} className="k-pdf-page-card" data-testid={`pdf-page-${p.page}`}>
							<header className="k-pdf-page-head">第 {p.page} 页</header>
							<pre className="k-pdf-page-text">{p.text || "（此页无可选中文本）"}</pre>
						</article>
					))}
				</div>
			)}

			{truncated && <div className="k-hint">PDF 内容较长，已按安全上限截断预览。</div>}
		</div>
	);
}
