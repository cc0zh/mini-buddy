import type { DiffLine } from "../../shared/contracts.ts";

export function DiffView({ lines, hideFileMeta = false }: { lines: DiffLine[]; hideFileMeta?: boolean }) {
	const visible = hideFileMeta
		? lines.filter((l) => !(l.type === "meta" && (l.text.startsWith("--- ") || l.text.startsWith("+++ "))))
		: lines;
	return (
		<section className="mb-diff-box" aria-label="文件变更对比">
			{visible.map((line, idx) => {
				if (line.type === "meta" || line.type === "hunk") {
					return (
						<div key={`${line.type}-${idx}`} className={`mb-diff-row is-${line.type}`}>
							{line.text}
						</div>
					);
				}
				const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
				return (
					<div key={`${line.type}-${idx}`} className={`mb-diff-row is-${line.type}`}>
						<span className="mb-diff-ln">{line.oldLine ?? ""}</span>
						<span className="mb-diff-ln">{line.newLine ?? ""}</span>
						<span className="mb-diff-sign">{sign}</span>
						<span className="mb-diff-text">{line.text || " "}</span>
					</div>
				);
			})}
		</section>
	);
}
