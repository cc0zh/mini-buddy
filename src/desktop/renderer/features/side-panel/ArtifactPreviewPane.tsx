import { Copy01Icon, Folder01Icon, QuoteDownIcon, Tick01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import type { ArtifactPreviewResult, ArtifactRef } from "../../../shared/contracts.ts";
import { formatFileSize } from "../../lib/format.ts";
import { DiffView } from "../../ui/DiffView.tsx";
import { AppIcon } from "../../ui/Icon.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";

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

	const handleCopyPath = () => {
		void navigator.clipboard?.writeText(displayPath).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1400);
		});
	};

	return (
		<section className="mb-pane" data-testid="artifact-preview-pane" aria-label={`预览 ${artifact.label}`}>
			<div className="mb-pane-head">
				<div className="mb-pane-head-text">
					<div className="mb-pane-title" title={artifact.label}>
						{artifact.label}
					</div>
					<div className="mb-pane-meta mb-preview-sub" title={displayPath}>
						{rootText ? `${rootText} · ` : ""}
						{artifact.path}
						{result?.ok ? ` · ${formatFileSize(result.bytes)}` : ""}
					</div>
				</div>
				<div className="mb-pane-head-actions">
					<button
						type="button"
						className="mb-icon-btn"
						title="复制路径"
						aria-label="复制路径"
						onClick={handleCopyPath}
					>
						<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={14.5} />
					</button>
					<button
						type="button"
						className="mb-icon-btn"
						title="在文件夹中定位"
						aria-label="在文件夹中定位"
						onClick={() => onReveal(artifact)}
					>
						<AppIcon icon={Folder01Icon} size={14.5} />
					</button>
				</div>
			</div>

			{artifact.diffText && (
				<div className="mb-pane-subbar">
					<div className="mb-segmented">
						<button
							type="button"
							className={`mb-seg-btn${tab === "content" ? " is-active" : ""}`}
							onClick={() => setTab("content")}
						>
							文件内容
						</button>
						<button
							type="button"
							className={`mb-seg-btn${tab === "diff" ? " is-active" : ""}`}
							onClick={() => setTab("diff")}
						>
							变更对比
						</button>
					</div>
				</div>
			)}

			<div className="mb-pane-body">
				{loading ? (
					<div className="mb-empty-inline">正在读取文件内容…</div>
				) : !result || !result.ok ? (
					<div className="mb-alert-strip is-danger">{result?.error ?? "无法预览此文件。"}</div>
				) : result.contentKind === "diff" && result.diffLines ? (
					<DiffView lines={result.diffLines} defaultExpanded />
				) : result.contentKind === "markdown" ? (
					<SafeMarkdown text={result.content} />
				) : (
					<pre className="mb-preview-pre">{result.content}</pre>
				)}
				{result?.ok && result.truncated && <div className="mb-hint">文件较长，已按安全上限截断预览。</div>}
			</div>

			<div className="mb-pane-footer is-row">
				<button type="button" className="mb-btn is-sm" onClick={() => onReveal(artifact)}>
					<AppIcon icon={Folder01Icon} size={13.5} />
					<span>在文件夹中显示</span>
				</button>
				<button type="button" className="mb-btn is-sm is-primary" onClick={() => onContinueEdit(artifact)}>
					<AppIcon icon={QuoteDownIcon} size={13.5} />
					<span>继续修改</span>
				</button>
			</div>
		</section>
	);
}
