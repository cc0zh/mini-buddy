import { Copy01Icon, Tick01Icon } from "@hugeicons/core-free-icons";
import { useId, useMemo, useState } from "react";
import { type MermaidSvgNode, type MermaidSvgScene, parseMermaidDiagram } from "../../shared/mermaid-render.ts";
import { AppIcon } from "./Icon.tsx";

const PIE_COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#06b6d4", "#ec4899", "#84cc16"];

function renderNodeShape(node: MermaidSvgNode) {
	const cx = node.x + node.width / 2;
	const cy = node.y + node.height / 2;

	if (node.shape === "start") {
		return <circle cx={cx} cy={cy} r={9} className="k-mmd-start" />;
	}
	if (node.shape === "end") {
		return (
			<g>
				<circle cx={cx} cy={cy} r={10} className="k-mmd-end-outer" />
				<circle cx={cx} cy={cy} r={5.5} className="k-mmd-start" />
			</g>
		);
	}
	if (node.shape === "diamond") {
		const pts = `${cx},${node.y} ${node.x + node.width},${cy} ${cx},${node.y + node.height} ${node.x},${cy}`;
		return <polygon points={pts} className="k-mmd-node-shape" />;
	}
	if (node.shape === "circle") {
		return <circle cx={cx} cy={cy} r={Math.min(node.width, node.height) / 2} className="k-mmd-node-shape" />;
	}
	if (node.shape === "stadium") {
		return (
			<rect
				x={node.x}
				y={node.y}
				width={node.width}
				height={node.height}
				rx={node.height / 2}
				ry={node.height / 2}
				className="k-mmd-node-shape"
			/>
		);
	}
	if (node.shape === "round") {
		return (
			<rect
				x={node.x}
				y={node.y}
				width={node.width}
				height={node.height}
				rx={10}
				ry={10}
				className="k-mmd-node-shape"
			/>
		);
	}
	if (node.shape === "database") {
		const rx = node.width / 2;
		const ry = 6;
		return (
			<g>
				<path
					d={`M ${node.x} ${node.y + ry} L ${node.x} ${node.y + node.height - ry} A ${rx} ${ry} 0 0 0 ${node.x + node.width} ${node.y + node.height - ry} L ${node.x + node.width} ${node.y + ry}`}
					className="k-mmd-node-shape"
				/>
				<ellipse cx={cx} cy={node.y + ry} rx={rx} ry={ry} className="k-mmd-node-shape" />
			</g>
		);
	}
	return (
		<rect x={node.x} y={node.y} width={node.width} height={node.height} rx={5} ry={5} className="k-mmd-node-shape" />
	);
}

function MermaidSvg({ scene }: { scene: MermaidSvgScene }) {
	const rawId = useId();
	const markerId = `mmd-arrow-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

	return (
		<svg
			className="k-mmd-svg"
			viewBox={`0 0 ${scene.width} ${scene.height}`}
			width={scene.width}
			height={scene.height}
			role="img"
			aria-label={scene.title || `Mermaid ${scene.kind} diagram`}
			data-testid="mermaid-svg"
		>
			<defs>
				<marker
					id={markerId}
					viewBox="0 0 10 10"
					refX="9"
					refY="5"
					markerWidth="7"
					markerHeight="7"
					orient="auto-start-reverse"
				>
					<path d="M 0 1.5 L 10 5 L 0 8.5 z" className="k-mmd-arrow-head" />
				</marker>
			</defs>

			{scene.title && (
				<text x={scene.width / 2} y={24} textAnchor="middle" className="k-mmd-title">
					{scene.title}
				</text>
			)}

			{scene.subgraphs.map((sg) => (
				<g key={sg.id}>
					<rect x={sg.x} y={sg.y} width={sg.width} height={sg.height} rx={8} className="k-mmd-subgraph" />
					<text x={sg.x + 10} y={sg.y + 16} className="k-mmd-subgraph-label">
						{sg.label}
					</text>
				</g>
			))}

			{scene.lifelines.map((ll) => (
				<g key={ll.id}>
					<line x1={ll.x} y1={ll.topY + ll.height} x2={ll.x} y2={ll.bottomY} className="k-mmd-lifeline" />
					<rect
						x={ll.x - ll.width / 2}
						y={ll.topY}
						width={ll.width}
						height={ll.height}
						rx={6}
						className="k-mmd-node-shape"
					/>
					<text x={ll.x} y={ll.topY + ll.height / 2 + 4} textAnchor="middle" className="k-mmd-node-label">
						{ll.label}
					</text>
				</g>
			))}

			{scene.edges.map((edge) => (
				<g key={edge.id}>
					<path
						d={edge.path}
						fill="none"
						className={`k-mmd-edge${edge.dashed ? " is-dashed" : ""}${edge.thick ? " is-thick" : ""}`}
						markerEnd={edge.arrow ? `url(#${markerId})` : undefined}
					/>
					{edge.label && edge.labelX !== undefined && edge.labelY !== undefined && (
						<text x={edge.labelX} y={edge.labelY} textAnchor="middle" className="k-mmd-edge-label">
							{edge.label}
						</text>
					)}
				</g>
			))}

			{scene.nodes.map((node) => (
				<g key={node.id}>
					{renderNodeShape(node)}
					{node.label && (
						<text
							x={node.x + node.width / 2}
							y={node.y + node.height / 2 + 4}
							textAnchor="middle"
							className="k-mmd-node-label"
						>
							{node.label}
						</text>
					)}
				</g>
			))}

			{scene.pieSlices.length > 0 && (
				<g>
					{scene.pieSlices.map((slice, idx) => (
						<path
							key={`${slice.label}_${idx}`}
							d={slice.path}
							fill={PIE_COLORS[slice.colorIndex % PIE_COLORS.length]}
							className="k-mmd-pie-slice"
						/>
					))}
					{scene.pieSlices.map((slice, idx) => {
						const ly = (scene.title ? 52 : 28) + idx * 24;
						return (
							<g key={`legend_${slice.label}_${idx}`}>
								<rect
									x={228}
									y={ly - 9}
									width={10}
									height={10}
									rx={2}
									fill={PIE_COLORS[slice.colorIndex % PIE_COLORS.length]}
								/>
								<text x={244} y={ly} className="k-mmd-legend-label">
									{slice.label} ({slice.percentage}%)
								</text>
							</g>
						);
					})}
				</g>
			)}
		</svg>
	);
}

interface MermaidPreviewProps {
	source: string;
	compact?: boolean;
}

export function MermaidPreview({ source, compact }: MermaidPreviewProps) {
	const [view, setView] = useState<"diagram" | "source">("diagram");
	const [copied, setCopied] = useState(false);

	const parsed = useMemo(() => parseMermaidDiagram(source), [source]);

	const handleCopy = () => {
		void navigator.clipboard?.writeText(source).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1400);
		});
	};

	return (
		<div className={`k-mermaid-box${compact ? " is-compact" : ""}`} data-testid="mermaid-preview">
			<div className="k-code-head">
				<span>mermaid{parsed.ok ? ` · ${parsed.scene.kind}` : ""}</span>
				<div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
					{parsed.ok && (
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
					<button type="button" className="k-code-copy" onClick={handleCopy} aria-label="复制 Mermaid 源码">
						<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={12.5} />
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
				</div>
			</div>

			{!parsed.ok ? (
				<div className="k-mermaid-fallback">
					<div className="k-hint">{parsed.error}</div>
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
					<MermaidSvg scene={parsed.scene} />
				</div>
			)}
		</div>
	);
}
