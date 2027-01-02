import { Copy01Icon, Tick01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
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
		<section className="k-diff-box" aria-label="文件变更对比" data-testid="diff-view">
			{visible.length > 0 && (
				<div className="k-diff-stats" data-testid="diff-summary-bar">
					<div className="k-diff-stats-counts">
						<span className="k-diff-pill is-add k-tabular" data-testid="diff-add-count">
							+{addCount}
						</span>
						<span className="k-diff-pill is-del k-tabular" data-testid="diff-del-count">
							-{delCount}
						</span>
						{changeTotal > 0 && (
							<span className="k-diff-ratio-bar" aria-hidden="true">
								<span className="is-add" style={{ width: `${addRatio}%` }} />
								<span className="is-del" style={{ width: `${100 - addRatio}%` }} />
							</span>
						)}
					</div>
					<div className="k-diff-stats-actions">
						{canCollapse && (
							<button type="button" className="k-diff-toggle" onClick={() => setExpanded((v) => !v)}>
								{expanded ? "收起差异" : `展开全部 ${visible.length} 行`}
							</button>
						)}
						<button
							type="button"
							className="k-code-action"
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
			<div className="k-diff-scroll">
				{shown.map((line, idx) => {
					if (line.type === "meta" || line.type === "hunk") {
						return (
							<div key={`${line.type}-${idx}`} className={`k-diff-row is-${line.type}`}>
								{line.text}
							</div>
						);
					}
					const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
					return (
						<div key={`${line.type}-${idx}`} className={`k-diff-row is-${line.type}`}>
							<span className="k-diff-ln">{line.oldLine ?? line.newLine ?? ""}</span>
							<span className="k-diff-sign">{sign}</span>
							<span className="k-diff-text">{line.text || " "}</span>
						</div>
					);
				})}
			</div>
		</section>
	);
}
