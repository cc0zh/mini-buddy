import { Check, Copy, FolderOpen, Quote, X } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import type { ArtifactPreviewResult, ArtifactRef } from "../../../shared/contracts.ts";
import { formatFileSize } from "../../lib/format.ts";
import { DiffView } from "../../ui/DiffView.tsx";
import { FileTypeIcon } from "../../ui/FileTypeIcon.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";
import { useOverlayFocus } from "../../ui/useOverlayFocus.tsx";

interface ArtifactPreviewModalProps {
	artifact: ArtifactRef;
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	onClose: () => void;
	onReveal: (art: ArtifactRef) => void;
	onContinueEdit: (art: ArtifactRef) => void;
}

export function ArtifactPreviewModal({
	artifact,
	fallbackFocusRef,
	onClose,
	onReveal,
	onContinueEdit,
}: ArtifactPreviewModalProps) {
	const [tab, setTab] = useState<"content" | "diff">(artifact.diffText ? "diff" : "content");
	const [loading, setLoading] = useState(true);
	const [result, setResult] = useState<ArtifactPreviewResult | null>(null);
	const [copied, setCopied] = useState(false);
	const dialogRef = useRef<HTMLDivElement>(null);

	useOverlayFocus({
		active: true,
		containerRef: dialogRef,
		onClose,
		trapFocus: true,
		fallbackFocusRef,
	});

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

	const handleCopyPath = () => {
		void navigator.clipboard?.writeText(displayPath).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1400);
		});
	};

	return (
		<div className="mb-modal-scrim">
			<button type="button" className="mb-modal-backdrop" aria-label="关闭预览" tabIndex={-1} onClick={onClose} />
			<div
				ref={dialogRef}
				tabIndex={-1}
				className="mb-preview-modal"
				role="dialog"
				aria-modal="true"
				aria-label={`预览 ${artifact.label}`}
				data-testid="artifact-preview-modal"
			>
				<div className="mb-preview-head">
					<FileTypeIcon filename={artifact.label} size={18} />
					<div className="mb-preview-head-meta">
						<div className="mb-preview-title">{artifact.label}</div>
						<div className="mb-preview-sub" title={displayPath}>
							{artifact.displayRoot || (result?.ok ? result.rootLabel : artifact.rootLabel)
								? `${artifact.displayRoot ?? (result?.ok ? result.rootLabel : artifact.rootLabel)} · `
								: ""}
							{artifact.path}
							{result?.ok ? ` · ${formatFileSize(result.bytes)}` : ""}
						</div>
					</div>
					<div className="mb-preview-head-actions">
						<button
							type="button"
							className="mb-icon-btn"
							title="复制路径"
							aria-label="复制路径"
							onClick={handleCopyPath}
						>
							{copied ? <Check size={15} /> : <Copy size={15} />}
						</button>
						<button
							type="button"
							className="mb-icon-btn"
							title="在文件夹中定位"
							aria-label="在文件夹中定位"
							onClick={() => onReveal(artifact)}
						>
							<FolderOpen size={15} />
						</button>
						<button type="button" className="mb-icon-btn" aria-label="关闭预览" onClick={onClose}>
							<X size={16} />
						</button>
					</div>
				</div>

				{artifact.diffText && (
					<div className="mb-preview-tabs">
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

				<div className="mb-preview-body">
					{loading ? (
						<div className="mb-empty-inline">正在读取文件内容…</div>
					) : !result || !result.ok ? (
						<div className="mb-alert-strip is-danger">{result?.error ?? "无法预览此文件。"}</div>
					) : result.contentKind === "diff" && result.diffLines ? (
						<DiffView lines={result.diffLines} />
					) : result.contentKind === "markdown" ? (
						<SafeMarkdown text={result.content} />
					) : (
						<pre className="mb-preview-pre">{result.content}</pre>
					)}
					{result?.ok && result.truncated && (
						<div className="mb-hint" style={{ marginTop: 10 }}>
							文件较长，已按安全上限截断预览。
						</div>
					)}
				</div>

				<div className="mb-preview-foot">
					<button type="button" className="mb-btn" onClick={() => onReveal(artifact)}>
						<FolderOpen size={14} />
						<span>在文件夹中显示</span>
					</button>
					<button
						type="button"
						className="mb-btn is-primary"
						onClick={() => {
							onClose();
							onContinueEdit(artifact);
						}}
					>
						<Quote size={14} />
						<span>继续修改</span>
					</button>
				</div>
			</div>
		</div>
	);
}
