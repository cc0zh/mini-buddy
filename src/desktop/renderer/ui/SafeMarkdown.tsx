import {
	ArrowDown02Icon,
	Copy01Icon,
	LinkSquare02Icon,
	TextWrapIcon,
	Tick01Icon,
	UnfoldLessIcon,
} from "@hugeicons/core-free-icons";
import { memo, type ReactNode, useMemo, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import { AppIcon } from "./Icon.tsx";
import { MermaidPreview } from "./MermaidPreview.tsx";
import { renderHighlightedLine } from "./syntaxHighlight.tsx";
import { useCopyFeedback } from "./useCopyFeedback.ts";

const FOLD_THRESHOLD_LINES = 24;
const REMARK_PLUGINS = [remarkGfm];

function isSafeExternalHref(href: string | undefined): href is string {
	if (!href) return false;
	return /^https?:\/\/[^\s]+$/i.test(href.trim());
}

function SafeExternalLink({ href, children }: { href?: string; children?: ReactNode }) {
	const { copied, copy } = useCopyFeedback();
	if (!isSafeExternalHref(href)) {
		return (
			<span className="k-md-link-inert" title={href ?? ""}>
				{children}
			</span>
		);
	}
	const cleanUrl = href.trim();
	return (
		<span className="group/link inline-flex max-w-full items-baseline gap-0.5 align-baseline">
			<a
				href={cleanUrl}
				title={cleanUrl}
				rel="noopener noreferrer"
				className="inline-flex items-baseline gap-0.5 text-control underline decoration-control/40 underline-offset-2 transition-colors hover:decoration-control"
				onClick={(e) => {
					e.preventDefault();
					void window.miniBuddy?.openExternalUrl?.(cleanUrl);
				}}
			>
				<span>{children}</span>
				<AppIcon icon={LinkSquare02Icon} size={11.5} className="inline shrink-0 self-center opacity-75" />
			</a>
			<button
				type="button"
				className="inline-flex size-4 shrink-0 items-center justify-center self-center rounded-[3px] text-muted-foreground opacity-0 transition-opacity group-hover/link:opacity-100 focus-visible:opacity-100 hover:bg-accent hover:text-[var(--text-strong)]"
				title={copied ? "已复制链接" : "复制链接"}
				aria-label={copied ? "已复制链接" : "复制链接"}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					copy(cleanUrl);
				}}
			>
				<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={11} />
			</button>
		</span>
	);
}

const CodeBlock = memo(function CodeBlock({
	children,
	className,
	streaming = false,
}: {
	children?: ReactNode;
	className?: string;
	streaming?: boolean;
}) {
	const { copied, copy } = useCopyFeedback();
	const lang = /language-([\w-]+)/.exec(className ?? "")?.[1] ?? "";
	const raw = String(children ?? "").replace(/\n$/, "");
	const lines = useMemo(() => raw.split("\n"), [raw]);
	const isLong = lines.length > FOLD_THRESHOLD_LINES;
	const [wrapped, setWrapped] = useState(false);
	const [folded, setFolded] = useState(isLong);

	const displayedLines = useMemo(
		() => (isLong && folded ? lines.slice(0, FOLD_THRESHOLD_LINES) : lines),
		[isLong, folded, lines],
	);
	const highlightedLines = useMemo(
		() => (lang.toLowerCase() === "mermaid" ? [] : displayedLines.map((line) => renderHighlightedLine(line, lang))),
		[displayedLines, lang],
	);

	if (lang.toLowerCase() === "mermaid") {
		if (streaming) {
			return (
				<div
					className="my-2.5 overflow-hidden rounded-[var(--radius-md)] border border-border bg-[var(--code-bg)]"
					data-testid="mermaid-streaming-placeholder"
				>
					<div className="flex items-center justify-between gap-2 border-b border-border bg-[var(--code-head-bg)] px-2.5 py-[5px] text-[11px] text-muted-foreground">
						<span className="font-mono font-medium lowercase text-[var(--text-secondary)]">mermaid</span>
						<span>正在生成图表…</span>
					</div>
					<pre className="k-scroll-visible m-0 overflow-x-auto px-3 py-2.5 font-mono text-[calc(var(--ui-px)-0.5px)] leading-[1.58] text-muted-foreground">
						<code>{raw}</code>
					</pre>
				</div>
			);
		}
		return <MermaidPreview source={raw} compact />;
	}

	const remainingLines = Math.max(0, lines.length - FOLD_THRESHOLD_LINES);
	const actionBtnBase =
		"h-[21px] gap-1 rounded-[4px] border-0 px-1.5 font-sans text-[11px] font-medium text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]";

	return (
		<div
			className="relative my-2.5 rounded-[var(--radius-md)] border border-border bg-[var(--code-bg)]"
			data-testid="md-code-block"
			data-wrapped={wrapped ? "true" : "false"}
			data-folded={isLong && folded ? "true" : "false"}
		>
			<div
				className="sticky top-0 z-[3] flex items-center justify-between gap-2 rounded-t-[calc(var(--radius-md)-1px)] border-b border-border bg-[var(--code-head-bg)] px-2.5 py-[5px] text-[11px] text-muted-foreground"
				data-testid="code-sticky-head"
			>
				<div className="inline-flex min-w-0 items-center gap-[7px]">
					<span className="font-mono font-medium lowercase text-[var(--text-secondary)]">{lang || "代码"}</span>
					<span className="text-[10.5px] tabular-nums text-muted-foreground">{lines.length} 行</span>
				</div>
				<div className="inline-flex shrink-0 items-center gap-[3px]">
					<Button
						variant="ghost"
						size="xs"
						className={cn(
							actionBtnBase,
							wrapped && "bg-control-soft text-control hover:bg-control-soft hover:text-control",
						)}
						data-testid="code-btn-wrap"
						aria-pressed={wrapped}
						title={wrapped ? "关闭自动换行" : "开启自动换行"}
						onClick={() => setWrapped((v) => !v)}
					>
						<AppIcon icon={TextWrapIcon} size={12} />
						<span>换行</span>
					</Button>
					{isLong && (
						<Button
							variant="ghost"
							size="xs"
							className={cn(
								actionBtnBase,
								folded && "bg-control-soft text-control hover:bg-control-soft hover:text-control",
							)}
							data-testid="code-btn-fold"
							aria-expanded={!folded}
							title={folded ? "展开全部代码" : "折叠长代码块"}
							onClick={() => setFolded((v) => !v)}
						>
							<AppIcon icon={folded ? ArrowDown02Icon : UnfoldLessIcon} size={12} />
							<span>{folded ? "展开" : "折叠"}</span>
						</Button>
					)}
					<Button
						variant="ghost"
						size="xs"
						className={actionBtnBase}
						data-testid="code-btn-copy"
						onClick={() => copy(raw)}
						aria-label="复制代码"
					>
						<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={12.5} />
						<span>{copied ? "已复制" : "复制"}</span>
					</Button>
				</div>
			</div>
			<div className="relative overflow-hidden rounded-b-[calc(var(--radius-md)-1px)]">
				<pre
					className={cn(
						"k-scroll-visible m-0 overflow-x-auto px-3 py-2.5 font-mono text-[calc(var(--ui-px)-0.5px)] leading-[1.58]",
						wrapped && "overflow-x-hidden whitespace-pre-wrap break-words",
						isLong && folded && "pb-[38px]",
					)}
				>
					<code className={className}>
						{highlightedLines.map((nodes, i) => {
							const lineNumber = i + 1;
							return (
								<span key={`cl-${lineNumber}`}>
									{nodes}
									{i < highlightedLines.length - 1 ? "\n" : ""}
								</span>
							);
						})}
					</code>
				</pre>
				{isLong && folded && (
					<div className="pointer-events-none absolute inset-x-0 bottom-0 flex h-[52px] items-end justify-center bg-[linear-gradient(to_bottom,transparent_0%,var(--code-fade-bg)_62%,var(--code-bg)_100%)] pb-2">
						<Button
							variant="outline"
							size="xs"
							className="pointer-events-auto h-6 gap-[5px] rounded-full border border-border-strong bg-popover px-2.5 font-sans text-[11px] font-medium text-foreground shadow-[var(--shadow-sheet)] hover:bg-accent hover:text-[var(--text-strong)]"
							data-testid="code-btn-expand-more"
							onClick={() => setFolded(false)}
						>
							<AppIcon icon={ArrowDown02Icon} size={12.5} />
							<span className="tabular-nums">展开剩余 {remainingLines} 行</span>
						</Button>
					</div>
				)}
			</div>
		</div>
	);
});

function createMarkdownComponents(streaming: boolean): Components {
	return {
		a: ({ children, href }) => <SafeExternalLink href={href}>{children}</SafeExternalLink>,
		img: ({ alt }) => <Badge variant="secondary">[图片：{alt || "未加载"}]</Badge>,
		table: ({ children }) => (
			<div
				className="k-scroll-visible my-2 w-full overflow-x-auto rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-card [&_table]:my-0 [&_table]:w-full [&_table]:border-collapse [&_table]:text-[calc(var(--ui-px)-1px)] [&_table]:tabular-nums [&_tbody_tr:hover]:bg-accent [&_tbody_tr:last-child_td]:border-b-0 [&_td]:max-w-[320px] [&_td]:whitespace-normal [&_td]:break-words [&_td]:border-0 [&_td]:border-r-[length:var(--border-width)] [&_td]:border-b-[length:var(--border-width)] [&_td]:border-border [&_td]:px-2.5 [&_td]:py-1.5 [&_td]:text-left [&_td]:align-top [&_td:last-child]:border-r-0 [&_th]:sticky [&_th]:top-0 [&_th]:max-w-[260px] [&_th]:truncate [&_th]:border-0 [&_th]:border-r-[length:var(--border-width)] [&_th]:border-b-[length:var(--border-width)] [&_th]:border-border [&_th]:bg-secondary [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_th]:align-top [&_th]:font-semibold [&_th]:text-[var(--text-strong)] [&_th:last-child]:border-r-0"
				data-testid="md-table-wrap"
			>
				<table>{children}</table>
			</div>
		),
		pre: ({ children }) => <>{children}</>,
		code: ({ className, children }) => {
			const content = String(children ?? "");
			const isBlock = Boolean(className) || content.includes("\n");
			if (isBlock) {
				return (
					<CodeBlock className={className} streaming={streaming}>
						{content}
					</CodeBlock>
				);
			}
			return <code className="k-inline-code">{children}</code>;
		},
	};
}

const MARKDOWN_COMPONENTS: Components = createMarkdownComponents(false);
const STREAMING_MARKDOWN_COMPONENTS: Components = createMarkdownComponents(true);

export function splitStreamingMarkdownBlocks(text: string): { stable: string[]; active: string } {
	if (!text) return { stable: [], active: "" };
	const lines = text.split("\n");
	const stable: string[] = [];
	let current: string[] = [];
	let fenceChar: "`" | "~" | null = null;
	let fenceLen = 0;

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const trimmed = line.trimStart();
		if (fenceChar === null) {
			const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
			if (openMatch) {
				fenceChar = openMatch[1]![0] as "`" | "~";
				fenceLen = openMatch[1]!.length;
			}
		} else {
			const closeRe = fenceChar === "`" ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/;
			const closeMatch = closeRe.exec(trimmed);
			if (closeMatch && closeMatch[1]!.length >= fenceLen) {
				fenceChar = null;
				fenceLen = 0;
			}
		}

		// Split on blank line when outside fenced code blocks and next line exists
		if (fenceChar === null && line.trim() === "" && current.length > 0 && i < lines.length - 1) {
			const block = current.join("\n").trimEnd();
			if (block) stable.push(block);
			current = [];
		} else {
			current.push(line);
		}
	}

	return { stable, active: current.join("\n") };
}

const StaticMarkdownBlock = memo(function StaticMarkdownBlock({
	text,
	streaming = false,
}: {
	text: string;
	streaming?: boolean;
}) {
	return (
		<ReactMarkdown
			remarkPlugins={REMARK_PLUGINS}
			skipHtml
			components={streaming ? STREAMING_MARKDOWN_COMPONENTS : MARKDOWN_COMPONENTS}
		>
			{text}
		</ReactMarkdown>
	);
});

export const SafeMarkdown = memo(function SafeMarkdown({
	text,
	streaming = false,
}: {
	text: string;
	streaming?: boolean;
}) {
	const split = useMemo(() => (streaming ? splitStreamingMarkdownBlocks(text) : null), [streaming, text]);

	if (streaming && split && split.stable.length > 0) {
		return (
			<div className="k-md">
				{split.stable.map((block, idx) => (
					<StaticMarkdownBlock key={`sb-${idx}-${block.length}`} text={block} streaming />
				))}
				{split.active && (
					<ReactMarkdown remarkPlugins={REMARK_PLUGINS} skipHtml components={STREAMING_MARKDOWN_COMPONENTS}>
						{split.active}
					</ReactMarkdown>
				)}
			</div>
		);
	}

	return (
		<div className="k-md">
			<ReactMarkdown
				remarkPlugins={REMARK_PLUGINS}
				skipHtml
				components={streaming ? STREAMING_MARKDOWN_COMPONENTS : MARKDOWN_COMPONENTS}
			>
				{text}
			</ReactMarkdown>
		</div>
	);
});
