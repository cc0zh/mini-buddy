import {
	ArrowDown02Icon,
	ArrowUp02Icon,
	Cancel01Icon,
	CodeIcon,
	Search01Icon,
	TextWrapIcon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import { AppIcon } from "./Icon.tsx";
import { inferLangFromPath, renderHighlightedLine } from "./syntaxHighlight.tsx";

interface MatchSpan {
	lineIndex: number;
	start: number;
	end: number;
	matchIdx: number;
}

interface CodeTextPreviewProps {
	content: string;
	filePath?: string;
	language?: string;
}

export function CodeTextPreview({ content, filePath, language }: CodeTextPreviewProps) {
	const [showLineNumbers, setShowLineNumbers] = useState(true);
	const [wordWrap, setWordWrap] = useState(false);
	const [query, setQuery] = useState("");
	const [activeMatch, setActiveMatch] = useState(0);
	const bodyRef = useRef<HTMLDivElement>(null);
	const lang = useMemo(() => language || inferLangFromPath(filePath), [language, filePath]);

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
		if (!spans || spans.length === 0) return renderHighlightedLine(line, lang);
		const parts: ReactNode[] = [];
		let cursor = 0;
		for (const span of spans) {
			if (span.start > cursor) {
				parts.push(
					<span key={`pre-${span.matchIdx}`}>{renderHighlightedLine(line.slice(cursor, span.start), lang)}</span>,
				);
			}
			const isActive = span.matchIdx === safeActiveIdx;
			parts.push(
				<mark
					key={span.matchIdx}
					data-match-idx={span.matchIdx}
					className={cn(
						"rounded-[2px] bg-[var(--search-match-bg)] px-px text-[var(--search-match-fg)]",
						isActive && "bg-[var(--search-match-active-bg)] outline-1 outline-send",
					)}
				>
					{line.slice(span.start, span.end)}
				</mark>,
			);
			cursor = span.end;
		}
		if (cursor < line.length) {
			parts.push(<span key="tail">{renderHighlightedLine(line.slice(cursor), lang)}</span>);
		}
		return parts;
	};

	return (
		<div className="flex min-w-0 flex-col gap-2" data-testid="code-text-preview">
			<div className="flex flex-wrap items-center justify-between gap-1.5" data-testid="preview-code-toolbar">
				<div className="flex h-[26px] min-w-[140px] flex-[1_1_160px] items-center gap-1.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border-strong bg-card px-[7px] focus-within:border-control">
					<AppIcon icon={Search01Icon} size={12.5} className="shrink-0 text-muted-foreground" />
					<input
						type="text"
						className="min-w-0 flex-1 border-0 bg-transparent text-[calc(var(--ui-px)-1px)] text-foreground outline-none placeholder:text-muted-foreground"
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
							<span
								className="px-0.5 text-[11px] whitespace-nowrap tabular-nums text-muted-foreground"
								data-testid="preview-search-count"
							>
								{matches.length > 0 ? `${safeActiveIdx + 1}/${matches.length}` : "0/0"}
							</span>
							<Button
								variant="ghost"
								size="icon-xs"
								className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
								data-testid="preview-search-prev"
								title="上一个匹配 (Shift+Enter)"
								aria-label="上一个匹配"
								disabled={matches.length === 0}
								onClick={goPrev}
							>
								<AppIcon icon={ArrowUp02Icon} size={12} />
							</Button>
							<Button
								variant="ghost"
								size="icon-xs"
								className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
								data-testid="preview-search-next"
								title="下一个匹配 (Enter)"
								aria-label="下一个匹配"
								disabled={matches.length === 0}
								onClick={goNext}
							>
								<AppIcon icon={ArrowDown02Icon} size={12} />
							</Button>
							<Button
								variant="ghost"
								size="icon-xs"
								className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
								aria-label="清空查找"
								onClick={() => setQuery("")}
							>
								<AppIcon icon={Cancel01Icon} size={11.5} />
							</Button>
						</>
					)}
				</div>

				<div className="inline-flex shrink-0 items-center gap-1">
					<button
						type="button"
						className={cn(
							"inline-flex h-6 items-center gap-1 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-card px-2 text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:border-border-strong hover:bg-accent hover:text-[var(--text-strong)]",
							showLineNumbers &&
								"border-control bg-control-soft text-control hover:border-control hover:bg-control-soft hover:text-control",
						)}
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
						className={cn(
							"inline-flex h-6 items-center gap-1 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-card px-2 text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:border-border-strong hover:bg-accent hover:text-[var(--text-strong)]",
							wordWrap &&
								"border-control bg-control-soft text-control hover:border-control hover:bg-control-soft hover:text-control",
						)}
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
				className="k-scroll-visible overflow-x-auto rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-[var(--code-bg)] py-1.5 font-mono text-[calc(var(--ui-px)-1.5px)] leading-[1.6]"
				data-testid="preview-code-surface"
				data-wrap={wordWrap ? "true" : "false"}
				data-linenumbers={showLineNumbers ? "true" : "false"}
			>
				{lines.map((line, idx) => {
					const lineNumber = idx + 1;
					return (
						<div
							key={`line-${lineNumber}`}
							className={cn(
								"flex items-baseline pr-3",
								!showLineNumbers && "pl-3",
								wordWrap ? "min-w-0 break-words whitespace-pre-wrap" : "min-w-max whitespace-pre",
							)}
						>
							{showLineNumbers && (
								<span
									className="mr-2.5 inline-block w-10 shrink-0 border-r-[length:var(--border-width)] border-border pr-2.5 text-right tabular-nums text-muted-foreground select-none"
									aria-hidden="true"
								>
									{lineNumber}
								</span>
							)}
							<span className="min-w-0 flex-1 text-foreground">{renderLineContent(line, idx)}</span>
						</div>
					);
				})}
			</div>
		</div>
	);
}
