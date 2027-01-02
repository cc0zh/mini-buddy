import { Copy01Icon, Tick01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";
import { detectMermaidDiagramKind, renderMermaidSvg } from "../../shared/mermaid-render.ts";
import { AppIcon } from "./Icon.tsx";
import { useCopyFeedback } from "./useCopyFeedback.ts";

function useResolvedTheme(): "light" | "dark" {
	const [theme, setTheme] = useState<"light" | "dark">(() =>
		document.documentElement.dataset.theme === "dark" ? "dark" : "light",
	);

	useEffect(() => {
		const root = document.documentElement;
		const sync = () => setTheme(root.dataset.theme === "dark" ? "dark" : "light");
		sync();
		const observer = new MutationObserver(sync);
		observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
		return () => observer.disconnect();
	}, []);

	return theme;
}

type RenderState =
	| { status: "loading"; kind?: string }
	| { status: "ready"; svg: string; kind?: string }
	| { status: "error"; error: string; kind?: string };

interface MermaidPreviewProps {
	source: string;
	compact?: boolean;
}

export function MermaidPreview({ source, compact }: MermaidPreviewProps) {
	const [view, setView] = useState<"diagram" | "source">("diagram");
	const { copied, copy } = useCopyFeedback();
	const theme = useResolvedTheme();
	const renderId = useId();
	const containerRef = useRef<HTMLDivElement | null>(null);
	const [state, setState] = useState<RenderState>(() => ({
		status: "loading",
		kind: detectMermaidDiagramKind(source),
	}));

	useEffect(() => {
		let cancelled = false;
		setState({ status: "loading", kind: detectMermaidDiagramKind(source) });
		void renderMermaidSvg(source, { id: renderId, theme }).then((res) => {
			if (cancelled) return;
			if (res.ok) {
				setState({ status: "ready", svg: res.svg, kind: res.kind });
			} else {
				setState({ status: "error", error: res.error, kind: detectMermaidDiagramKind(source) });
			}
		});
		return () => {
			cancelled = true;
		};
	}, [source, theme, renderId]);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		container.replaceChildren();
		if (state.status !== "ready" || view !== "diagram") return;

		const parsedDoc = new DOMParser().parseFromString(state.svg, "image/svg+xml");
		const svgEl = parsedDoc.documentElement;
		if (!svgEl || svgEl.tagName.toLowerCase() !== "svg") return;

		// Strip any disallowed active nodes or event attributes before adopting into the live document.
		for (const bad of Array.from(svgEl.querySelectorAll("script, iframe, object, embed"))) {
			bad.remove();
		}
		for (const el of Array.from(svgEl.querySelectorAll("*"))) {
			for (const attr of Array.from(el.attributes)) {
				const name = attr.name.toLowerCase();
				if (
					name.startsWith("on") ||
					((name === "href" || name === "xlink:href") && /^\s*(?:javascript|vbscript):/i.test(attr.value))
				) {
					el.removeAttribute(attr.name);
				}
			}
		}

		const adopted = document.importNode(svgEl, true);
		adopted.setAttribute("data-testid", "mermaid-svg");
		adopted.classList.add("k-mmd-svg");
		container.appendChild(adopted);
	}, [state, view]);

	return (
		<div className={`k-mermaid-box${compact ? " is-compact" : ""}`} data-testid="mermaid-preview">
			<div className="k-code-head">
				<span>mermaid{state.kind ? ` · ${state.kind}` : ""}</span>
				<div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
					{state.status !== "error" && (
						<div className="k-segmented is-compact">
							<button
								type="button"
								className={`k-seg-btn${view === "diagram" ? " is-active" : ""}`}
								onClick={() => setView("diagram")}
							>
								图表
							</button>
							<button
								type="button"
								className={`k-seg-btn${view === "source" ? " is-active" : ""}`}
								onClick={() => setView("source")}
							>
								源码
							</button>
						</div>
					)}
					<button
						type="button"
						className="k-code-copy"
						onClick={() => copy(source)}
						aria-label="复制 Mermaid 源码"
					>
						<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={12.5} />
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
				</div>
			</div>

			{state.status === "error" ? (
				<div className="k-mermaid-fallback">
					<div className="k-hint">{state.error}</div>
					<pre>
						<code>{source}</code>
					</pre>
				</div>
			) : view === "source" ? (
				<pre className="k-mermaid-source">
					<code>{source}</code>
				</pre>
			) : (
				<div className="k-mermaid-canvas">
					{state.status === "loading" && <div className="k-hint">正在渲染图表…</div>}
					<div ref={containerRef} className="k-mermaid-svg-host" />
				</div>
			)}
		</div>
	);
}
