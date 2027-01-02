import { Copy01Icon, Tick01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { AppIcon } from "./Icon.tsx";
import { MermaidPreview } from "./MermaidPreview.tsx";
import { useCopyFeedback } from "./useCopyFeedback.ts";

function CodeBlock({ children, className }: { children?: ReactNode; className?: string }) {
	const { copied, copy } = useCopyFeedback();
	const lang = /language-([\w-]+)/.exec(className ?? "")?.[1] ?? "";
	const raw = String(children ?? "").replace(/\n$/, "");
	if (lang.toLowerCase() === "mermaid") {
		return <MermaidPreview source={raw} compact />;
	}
	return (
		<div className="k-code-block">
			<div className="k-code-head">
				<span>{lang || "代码"}</span>
				<button type="button" className="k-code-copy" onClick={() => copy(raw)} aria-label="复制代码">
					<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={12.5} />
					<span>{copied ? "已复制" : "复制"}</span>
				</button>
			</div>
			<pre>
				<code className={className}>{raw}</code>
			</pre>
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
