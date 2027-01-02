import { useState } from "react";
import type { DiffLine } from "../../shared/contracts.ts";

const COLLAPSE_AFTER_LINES = 14;

export function DiffView({
	lines,
	hideFileMeta = false,
	defaultExpanded = false,
}: {
	lines: DiffLine[];
	hideFileMeta?: boolean;
	defaultExpanded?: boolean;
}) {
	const visible = hideFileMeta
		? lines.filter((l) => !(l.type === "meta" && (l.text.startsWith("--- ") || l.text.startsWith("+++ "))))
		: lines;
	const [expanded, setExpanded] = useState(defaultExpanded);
	const canCollapse = visible.length > COLLAPSE_AFTER_LINES;
	const shown = canCollapse && !expanded ? visible.slice(0, COLLAPSE_AFTER_LINES) : visible;

	const addCount = visible.filter((l) => l.type === "add").length;
	const delCount = visible.filter((l) => l.type === "del").length;

	return (
		<section className="k-diff-box" aria-label="文件变更对比">
			{(addCount > 0 || delCount > 0) && (
				<div className="k-diff-stats">
					{addCount > 0 && <span className="is-add">+{addCount}</span>}
					{delCount > 0 && <span className="is-del">-{delCount}</span>}
					{canCollapse && (
						<button type="button" className="k-diff-toggle" onClick={() => setExpanded((v) => !v)}>
							{expanded ? "收起差异" : `展开全部 ${visible.length} 行`}
						</button>
					)}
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
