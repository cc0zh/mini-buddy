import { ArrowDown02Icon, Copy01Icon, TextWrapIcon, Tick01Icon, UnfoldLessIcon } from "@hugeicons/core-free-icons";
import { type ReactNode, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { AppIcon } from "./Icon.tsx";
import { MermaidPreview } from "./MermaidPreview.tsx";
import { useCopyFeedback } from "./useCopyFeedback.ts";

const FOLD_THRESHOLD_LINES = 24;

function CodeBlock({ children, className }: { children?: ReactNode; className?: string }) {
	const { copied, copy } = useCopyFeedback();
	const lang = /language-([\w-]+)/.exec(className ?? "")?.[1] ?? "";
	const raw = String(children ?? "").replace(/\n$/, "");
	const lines = useMemo(() => raw.split("\n"), [raw]);
	const isLong = lines.length > FOLD_THRESHOLD_LINES;
	const [wrapped, setWrapped] = useState(false);
	const [folded, setFolded] = useState(isLong);

	if (lang.toLowerCase() === "mermaid") {
		return <MermaidPreview source={raw} compact />;
	}

	const remainingLines = Math.max(0, lines.length - FOLD_THRESHOLD_LINES);
	const displayedText = isLong && folded ? lines.slice(0, FOLD_THRESHOLD_LINES).join("\n") : raw;

	return (
		<div
			className={`k-code-block${wrapped ? " is-wrapped" : ""}${isLong && folded ? " is-folded" : ""}`}
			data-testid="md-code-block"
			data-wrapped={wrapped ? "true" : "false"}
			data-folded={isLong && folded ? "true" : "false"}
		>
			<div className="k-code-head" data-testid="code-sticky-head">
				<div className="k-code-head-left">
					<span className="k-code-lang">{lang || "代码"}</span>
					<span className="k-code-lines k-tabular">{lines.length} 行</span>
				</div>
				<div className="k-code-head-actions">
					<button
						type="button"
						className={`k-code-action${wrapped ? " is-active" : ""}`}
						data-testid="code-btn-wrap"
						aria-pressed={wrapped}
						title={wrapped ? "关闭自动换行" : "开启自动换行"}
						onClick={() => setWrapped((v) => !v)}
					>
						<AppIcon icon={TextWrapIcon} size={12} />
						<span>换行</span>
					</button>
					{isLong && (
						<button
							type="button"
							className={`k-code-action${folded ? " is-active" : ""}`}
							data-testid="code-btn-fold"
							aria-expanded={!folded}
							title={folded ? "展开全部代码" : "折叠长代码块"}
							onClick={() => setFolded((v) => !v)}
						>
							<AppIcon icon={folded ? ArrowDown02Icon : UnfoldLessIcon} size={12} />
							<span>{folded ? "展开" : "折叠"}</span>
						</button>
					)}
					<button
						type="button"
						className="k-code-action k-code-copy"
						data-testid="code-btn-copy"
						onClick={() => copy(raw)}
						aria-label="复制代码"
					>
						<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={12.5} />
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
				</div>
			</div>
			<div className="k-code-body">
				<pre>
					<code className={className}>{displayedText}</code>
				</pre>
				{isLong && folded && (
					<div className="k-code-fade-bar">
						<button
							type="button"
							className="k-code-expand-btn"
							data-testid="code-btn-expand-more"
							onClick={() => setFolded(false)}
						>
							<AppIcon icon={ArrowDown02Icon} size={12.5} />
							<span className="k-tabular">展开剩余 {remainingLines} 行</span>
						</button>
					</div>
				)}
			</div>
		</div>
	);
}

export function SafeMarkdown({ text }: { text: string }) {
	return (
		<div className="k-md">
			<ReactMarkdown
				remarkPlugins={[remarkGfm]}
				skipHtml
				components={{
					// Never auto-navigate or passively fetch external images/links inside desktop renderer.
					a: ({ children, href }) => (
						<span className="k-md-link-inert" title={href ?? ""}>
							{children}
						</span>
					),
					img: ({ alt }) => <span className="k-badge is-neutral">[图片：{alt || "未加载"}]</span>,
					table: ({ children }) => (
						<div className="k-table-wrap is-md" data-testid="md-table-wrap">
							<table>{children}</table>
						</div>
					),
					pre: ({ children }) => <>{children}</>,
					code: ({ className, children }) => {
						const content = String(children ?? "");
						const isBlock = Boolean(className) || content.includes("\n");
						if (isBlock) {
							return <CodeBlock className={className}>{content}</CodeBlock>;
						}
						return <code className="k-inline-code">{children}</code>;
					},
				}}
			>
				{text}
			</ReactMarkdown>
		</div>
	);
}
