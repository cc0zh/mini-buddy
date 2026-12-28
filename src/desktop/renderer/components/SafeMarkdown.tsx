import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export function SafeMarkdown({ text }: { text: string }) {
	return (
		<div className="md-body">
			<ReactMarkdown
				remarkPlugins={[remarkGfm]}
				skipHtml
				components={{
					// Never auto-navigate or passively fetch external images/links inside desktop renderer.
					a: ({ children, href }) => (
						<span className="md-link-inert" title={href ?? ""}>
							{children}
						</span>
					),
					img: ({ alt }) => <span className="pill">[图片: {alt || "未加载"}]</span>,
				}}
			>
				{text}
			</ReactMarkdown>
		</div>
	);
}
