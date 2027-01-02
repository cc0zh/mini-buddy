import { Copy01Icon, Folder01Icon, PencilEdit02Icon, Tick01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import type { ArtifactPreviewResult, ArtifactRef } from "../../../shared/contracts.ts";
import { formatFileSize } from "../../lib/format.ts";
import { DiffView } from "../../ui/DiffView.tsx";
import { AppIcon } from "../../ui/Icon.tsx";
import { MermaidPreview } from "../../ui/MermaidPreview.tsx";
import { PdfPreview } from "../../ui/PdfPreview.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";
import { TablePreview } from "../../ui/TablePreview.tsx";

interface ArtifactPreviewPaneProps {
	artifact: ArtifactRef;
	onReveal: (art: ArtifactRef) => void;
	onContinueEdit: (art: ArtifactRef) => void;
}

export function ArtifactPreviewPane({ artifact, onReveal, onContinueEdit }: ArtifactPreviewPaneProps) {
	const [tab, setTab] = useState<"content" | "diff">(artifact.diffText ? "diff" : "content");
	const [loading, setLoading] = useState(true);
	const [result, setResult] = useState<ArtifactPreviewResult | null>(null);
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		setTab(artifact.diffText ? "diff" : "content");
	}, [artifact]);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		const target = artifact.fullPath ?? artifact.path;
		const diffArg = tab === "diff" ? artifact.diffText : undefined;
		const hint = { rootLabel: artifact.rootLabel, rootPath: artifact.rootPath };
		void window.miniBuddy
			.previewArtifact(target, diffArg, hint)
			.then((res) => {
				if (!cancelled) setResult(res);
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [artifact, tab]);

	const displayPath = artifact.fullPath ?? artifact.path;
	const rootText = artifact.displayRoot || (result?.ok ? result.rootLabel : artifact.rootLabel);
	const normalizedPath = artifact.path.replace(/\\/g, "/");
	const lastSlash = normalizedPath.lastIndexOf("/");
	const relDir = lastSlash > 0 ? normalizedPath.slice(0, lastSlash) : "";
	const locationParts = [rootText, relDir].filter(Boolean);
	const metaText = [
		locationParts.length > 0 ? locationParts.join(" / ") : artifact.path,
		result?.ok ? formatFileSize(result.bytes) : "",
	]
		.filter(Boolean)
		.join(" · ");

	const handleCopyPath = () => {
		void navigator.clipboard?.writeText(displayPath).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1400);
		});
	};

	return (
		<section className="k-pane" data-testid="artifact-preview-pane" aria-label={`预览 ${artifact.label}`}>
			<div className="k-pane-meta-bar">
				<div className="k-pane-meta k-preview-sub" title={displayPath}>
					{metaText}
				</div>
				<div className="k-pane-head-actions">
					{artifact.diffText && (
						<div className="k-segmented is-compact">
							<button
								type="button"
								className={`k-seg-btn${tab === "content" ? " is-active" : ""}`}
								onClick={() => setTab("content")}
							>
								内容
							</button>
							<button
								type="button"
								className={`k-seg-btn${tab === "diff" ? " is-active" : ""}`}
								onClick={() => setTab("diff")}
							>
								差异
							</button>
						</div>
					)}
					<button
						type="button"
						className="k-icon-btn"
						title="复制路径"
						aria-label="复制路径"
						onClick={handleCopyPath}
					>
						<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={14} />
					</button>
				</div>
			</div>

			<div className="k-pane-body">
				{loading ? (
					<div className="k-empty-inline">正在读取文件内容…</div>
				) : !result || !result.ok ? (
					<div className="k-alert-strip is-danger">{result?.error ?? "无法预览此文件。"}</div>
				) : result.contentKind === "diff" && result.diffLines ? (
					<DiffView lines={result.diffLines} defaultExpanded />
				) : result.contentKind === "pdf" ? (
					<PdfPreview
						pages={result.pdfPages ?? []}
						totalPages={result.pdfTotalPages ?? result.pdfPages?.length ?? 0}
						noText={result.pdfNoText}
						truncated={result.truncated}
					/>
				) : result.contentKind === "table" ? (
					<TablePreview rawContent={result.content} format={result.tableFormat ?? "csv"} />
				) : result.contentKind === "mermaid" ? (
					<MermaidPreview source={result.content} />
				) : result.contentKind === "markdown" ? (
					<SafeMarkdown text={result.content} />
				) : (
					<pre className="k-preview-pre">{result.content}</pre>
				)}
				{result?.ok && result.truncated && result.contentKind !== "pdf" && (
					<div className="k-hint">文件较长，已按安全上限截断预览。</div>
				)}
			</div>

			<div className="k-pane-footer is-row">
				<button type="button" className="k-btn is-sm" onClick={() => onReveal(artifact)}>
					<AppIcon icon={Folder01Icon} size={13.5} />
					<span>在文件夹中显示</span>
				</button>
				<button type="button" className="k-btn is-sm is-primary" onClick={() => onContinueEdit(artifact)}>
					<AppIcon icon={PencilEdit02Icon} size={13.5} />
					<span>继续修改</span>
				</button>
			</div>
		</section>
	);
}
