import {
	ArrowDown02Icon,
	ArrowUp02Icon,
	Cancel01Icon,
	CodeIcon,
	Search01Icon,
	TextWrapIcon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { AppIcon } from "./Icon.tsx";

interface MatchSpan {
	lineIndex: number;
	start: number;
	end: number;
	matchIdx: number;
}

interface CodeTextPreviewProps {
	content: string;
}

export function CodeTextPreview({ content }: CodeTextPreviewProps) {
	const [showLineNumbers, setShowLineNumbers] = useState(true);
	const [wordWrap, setWordWrap] = useState(false);
	const [query, setQuery] = useState("");
	const [activeMatch, setActiveMatch] = useState(0);
	const bodyRef = useRef<HTMLDivElement>(null);

	const lines = useMemo(() => content.split("\n"), [content]);

	const { matches, matchesByLine } = useMemo(() => {
		const q = query.trim().toLowerCase();
		const all: MatchSpan[] = [];
		const byLine = new Map<number, MatchSpan[]>();
		if (!q) return { matches: all, matchesByLine: byLine };

		for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
			const lower = lines[lineIdx]!.toLowerCase();
			let pos = 0;
			while (pos <= lower.length - q.length) {
				const found = lower.indexOf(q, pos);
				if (found < 0) break;
				const span: MatchSpan = {
					lineIndex: lineIdx,
					start: found,
					end: found + q.length,
					matchIdx: all.length,
				};
				all.push(span);
				const list = byLine.get(lineIdx) ?? [];
				list.push(span);
				byLine.set(lineIdx, list);
				pos = found + Math.max(1, q.length);
			}
		}
		return { matches: all, matchesByLine: byLine };
	}, [lines, query]);

	const safeActiveIdx = matches.length > 0 ? ((activeMatch % matches.length) + matches.length) % matches.length : -1;

	useEffect(() => {
		if (safeActiveIdx < 0) return;
		const mark = bodyRef.current?.querySelector<HTMLElement>(`[data-match-idx="${safeActiveIdx}"]`);
		mark?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [safeActiveIdx]);

	const goPrev = () => {
		if (matches.length === 0) return;
		setActiveMatch((cur) => (cur - 1 + matches.length) % matches.length);
	};

	const goNext = () => {
		if (matches.length === 0) return;
		setActiveMatch((cur) => (cur + 1) % matches.length);
	};

	const renderLineContent = (line: string, lineIdx: number): ReactNode => {
		const spans = matchesByLine.get(lineIdx);
		if (!spans || spans.length === 0) return line || " ";
		const parts: ReactNode[] = [];
		let cursor = 0;
		for (const span of spans) {
			if (span.start > cursor) {
				parts.push(line.slice(cursor, span.start));
			}
			const isActive = span.matchIdx === safeActiveIdx;
			parts.push(
				<mark
					key={span.matchIdx}
					data-match-idx={span.matchIdx}
					className={`k-search-mark${isActive ? " is-active" : ""}`}
				>
					{line.slice(span.start, span.end)}
				</mark>,
			);
			cursor = span.end;
		}
		if (cursor < line.length) {
			parts.push(line.slice(cursor));
		}
		return parts;
	};

	return (
		<div className="k-code-preview" data-testid="code-text-preview">
			<div className="k-preview-code-toolbar" data-testid="preview-code-toolbar">
				<div className="k-preview-search is-inline">
					<AppIcon icon={Search01Icon} size={12.5} className="k-tone-muted k-shrink-0" />
					<input
						type="text"
						data-testid="preview-search-input"
						aria-label="在文件内查找"
						placeholder="查找文本…"
						value={query}
						onChange={(e) => {
							setQuery(e.target.value);
							setActiveMatch(0);
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								if (e.shiftKey) goPrev();
								else goNext();
							} else if (e.key === "Escape" && query) {
								e.preventDefault();
								e.stopPropagation();
								setQuery("");
							}
						}}
					/>
					{query && (
						<>
							<span className="k-preview-search-count k-tabular" data-testid="preview-search-count">
								{matches.length > 0 ? `${safeActiveIdx + 1}/${matches.length}` : "0/0"}
							</span>
							<button
								type="button"
								className="k-icon-btn is-xs"
								data-testid="preview-search-prev"
								title="上一个匹配 (Shift+Enter)"
								aria-label="上一个匹配"
								disabled={matches.length === 0}
								onClick={goPrev}
							>
								<AppIcon icon={ArrowUp02Icon} size={12} />
							</button>
							<button
								type="button"
								className="k-icon-btn is-xs"
								data-testid="preview-search-next"
								title="下一个匹配 (Enter)"
								aria-label="下一个匹配"
								disabled={matches.length === 0}
								onClick={goNext}
							>
								<AppIcon icon={ArrowDown02Icon} size={12} />
							</button>
							<button
								type="button"
								className="k-icon-btn is-xs"
								aria-label="清空查找"
								onClick={() => setQuery("")}
							>
								<AppIcon icon={Cancel01Icon} size={11.5} />
							</button>
						</>
					)}
				</div>

				<div className="k-preview-code-toggles">
					<button
						type="button"
						className={`k-tool-pill${showLineNumbers ? " is-active" : ""}`}
						data-testid="preview-btn-linenumbers"
						aria-pressed={showLineNumbers}
						title={showLineNumbers ? "隐藏行号" : "显示行号"}
						onClick={() => setShowLineNumbers((v) => !v)}
					>
						<AppIcon icon={CodeIcon} size={12} />
						<span>行号</span>
					</button>
					<button
						type="button"
						className={`k-tool-pill${wordWrap ? " is-active" : ""}`}
						data-testid="preview-btn-wrap"
						aria-pressed={wordWrap}
						title={wordWrap ? "关闭自动换行" : "开启自动换行"}
						onClick={() => setWordWrap((v) => !v)}
					>
						<AppIcon icon={TextWrapIcon} size={12} />
						<span>换行</span>
					</button>
				</div>
			</div>

			<div
				ref={bodyRef}
				className={`k-preview-code-surface${wordWrap ? " is-wrap" : ""}${showLineNumbers ? " has-gutter" : ""}`}
				data-testid="preview-code-surface"
				data-wrap={wordWrap ? "true" : "false"}
				data-linenumbers={showLineNumbers ? "true" : "false"}
			>
				{lines.map((line, idx) => {
					const lineNumber = idx + 1;
					return (
						<div key={`line-${lineNumber}`} className="k-preview-code-line">
							{showLineNumbers && (
								<span className="k-preview-ln k-tabular" aria-hidden="true">
									{lineNumber}
								</span>
							)}
							<span className="k-preview-line-text">{renderLineContent(line, idx)}</span>
						</div>
					);
				})}
			</div>
		</div>
	);
}
