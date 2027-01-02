import { Copy01Icon, Tick01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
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
		container.appendChild(adopted);
	}, [state, view]);

	return (
		<div
			className={cn(
				"my-1.5 overflow-hidden rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-card",
				compact && "my-2.5",
			)}
			data-testid="mermaid-preview"
		>
			<div className="flex items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border bg-[var(--code-head-bg)] px-2.5 py-[5px] text-[11px] text-muted-foreground">
				<span className="font-mono font-medium lowercase text-[var(--text-secondary)]">
					mermaid{state.kind ? ` · ${state.kind}` : ""}
				</span>
				<div className="inline-flex shrink-0 items-center gap-1.5">
					{state.status !== "error" && (
						<div className="inline-flex items-center gap-0.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary p-[1.5px]">
							<button
								type="button"
								className={cn(
									"inline-flex h-5 items-center gap-1 rounded-[4px] px-[7px] text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
									view === "diagram" &&
										"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
								)}
								onClick={() => setView("diagram")}
							>
								图表
							</button>
							<button
								type="button"
								className={cn(
									"inline-flex h-5 items-center gap-1 rounded-[4px] px-[7px] text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
									view === "source" &&
										"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
								)}
								onClick={() => setView("source")}
							>
								源码
							</button>
						</div>
					)}
					<Button
						variant="ghost"
						size="xs"
						className="h-[21px] gap-1 rounded-[4px] border-0 px-1.5 font-sans text-[11px] font-medium text-[var(--text-secondary)] hover:bg-accent hover:text-[var(--text-strong)]"
						onClick={() => copy(source)}
						aria-label="复制 Mermaid 源码"
					>
						<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={12.5} />
						<span>{copied ? "已复制" : "复制"}</span>
					</Button>
				</div>
			</div>

			{state.status === "error" ? (
				<div>
					<div className="px-3 pt-2 pb-1 text-[calc(var(--ui-px)-1px)] text-muted-foreground">{state.error}</div>
					<pre className="m-0 overflow-x-auto bg-secondary px-3 py-2.5 font-mono text-xs leading-normal">
						<code>{source}</code>
					</pre>
				</div>
			) : view === "source" ? (
				<pre className="m-0 overflow-x-auto bg-secondary px-3 py-2.5 font-mono text-xs leading-normal">
					<code>{source}</code>
				</pre>
			) : (
				<div className="flex justify-center overflow-x-auto bg-card p-3">
					{state.status === "loading" && (
						<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">正在渲染图表…</div>
					)}
					<div ref={containerRef} className="[&_svg]:block [&_svg]:h-auto [&_svg]:max-w-full" />
				</div>
			)}
		</div>
	);
}
