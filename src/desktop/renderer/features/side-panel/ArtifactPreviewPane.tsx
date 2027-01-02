import { Copy01Icon, Folder01Icon, PencilEdit02Icon, Tick01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { cn } from "@/lib/utils.ts";
import type { ArtifactPreviewResult, ArtifactRef } from "../../../shared/contracts.ts";
import { formatFileSize } from "../../lib/format.ts";
import { CodeTextPreview } from "../../ui/CodeTextPreview.tsx";
import { DiffView } from "../../ui/DiffView.tsx";
import { AppIcon } from "../../ui/Icon.tsx";
import { MermaidPreview } from "../../ui/MermaidPreview.tsx";
import { PdfPreview } from "../../ui/PdfPreview.tsx";
import { SafeMarkdown } from "../../ui/SafeMarkdown.tsx";
import { TablePreview } from "../../ui/TablePreview.tsx";
import { useCopyFeedback } from "../../ui/useCopyFeedback.ts";

interface ArtifactPreviewPaneProps {
	artifact: ArtifactRef;
	onReveal: (art: ArtifactRef) => void;
	onContinueEdit: (art: ArtifactRef) => void;
}

export function ArtifactPreviewPane({ artifact, onReveal, onContinueEdit }: ArtifactPreviewPaneProps) {
	const [tab, setTab] = useState<"content" | "diff">(artifact.diffText ? "diff" : "content");
	const [loading, setLoading] = useState(true);
	const [result, setResult] = useState<ArtifactPreviewResult | null>(null);
	const { copied, copy } = useCopyFeedback();

	const artifactTarget = artifact.fullPath ?? artifact.path;
	const artifactDiffText = artifact.diffText;
	const artifactRootLabel = artifact.rootLabel;
	const artifactRootPath = artifact.rootPath;

	useEffect(() => {
		void artifactTarget;
		setTab(artifactDiffText ? "diff" : "content");
	}, [artifactTarget, artifactDiffText]);

	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		const diffArg = tab === "diff" ? artifactDiffText : undefined;
		const hint = { rootLabel: artifactRootLabel, rootPath: artifactRootPath };
		void window.miniBuddy
			.previewArtifact(artifactTarget, diffArg, hint)
			.then((res) => {
				if (!cancelled) setResult(res);
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [artifactTarget, artifactDiffText, artifactRootLabel, artifactRootPath, tab]);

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

	return (
		<section
			className="flex min-h-0 flex-1 flex-col overflow-hidden"
			data-testid="artifact-preview-pane"
			aria-label={`预览 ${artifact.label}`}
		>
			<div className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border bg-card py-[5px] pr-2.5 pl-3">
				<div
					className="k-preview-sub min-w-0 flex-1 truncate text-[11.5px] tabular-nums text-muted-foreground"
					title={displayPath}
				>
					{metaText}
				</div>
				<div className="inline-flex shrink-0 items-center gap-[3px]">
					{artifact.diffText && (
						<div className="inline-flex items-center gap-0.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary p-[1.5px]">
							<button
								type="button"
								className={cn(
									"inline-flex h-5 items-center gap-1 rounded-[4px] px-[7px] text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
									tab === "content" &&
										"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
								)}
								onClick={() => setTab("content")}
							>
								内容
							</button>
							<button
								type="button"
								className={cn(
									"inline-flex h-5 items-center gap-1 rounded-[4px] px-[7px] text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
									tab === "diff" &&
										"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
								)}
								onClick={() => setTab("diff")}
							>
								差异
							</button>
						</div>
					)}
					<Button
						variant="ghost"
						size="icon-sm"
						className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
						title="复制路径"
						aria-label="复制路径"
						onClick={() => copy(displayPath)}
					>
						<AppIcon icon={copied ? Tick01Icon : Copy01Icon} size={14} />
					</Button>
				</div>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3">
				{loading ? (
					<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
						正在读取文件内容…
					</div>
				) : !result || !result.ok ? (
					<div className="flex items-center gap-2 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-destructive/25 bg-danger-soft px-[11px] py-2 text-[calc(var(--ui-px)-0.5px)] leading-[1.45] text-destructive">
						{result?.error ?? "无法预览此文件。"}
					</div>
				) : result.contentKind === "diff" && result.diffLines ? (
					<DiffView lines={result.diffLines} filePath={displayPath} defaultExpanded fillHeight />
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
					<CodeTextPreview content={result.content} filePath={displayPath} />
				)}
				{result?.ok && result.truncated && result.contentKind !== "pdf" && (
					<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
						文件较长，已按安全上限截断预览。
					</div>
				)}
			</div>

			<div className="flex shrink-0 flex-row items-center justify-between gap-1.5 border-t-[length:var(--border-width)] border-border bg-secondary px-3 py-2.5">
				<Button variant="outline" size="sm" onClick={() => onReveal(artifact)}>
					<AppIcon icon={Folder01Icon} size={13.5} />
					<span>在文件夹中显示</span>
				</Button>
				<Button variant="default" size="sm" onClick={() => onContinueEdit(artifact)}>
					<AppIcon icon={PencilEdit02Icon} size={13.5} />
					<span>继续修改</span>
				</Button>
			</div>
		</section>
	);
}
