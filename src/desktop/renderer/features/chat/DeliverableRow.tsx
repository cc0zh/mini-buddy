import { Folder01Icon, PencilEdit02Icon, ViewIcon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button.tsx";
import type { ArtifactRef } from "../../../shared/contracts.ts";
import { formatFileSize } from "../../lib/format.ts";
import { AppIcon, fileIconForName } from "../../ui/Icon.tsx";

interface DeliverableRowProps {
	art: ArtifactRef;
	onPreview: (art: ArtifactRef) => void;
	onReveal: (art: ArtifactRef) => void;
	onContinueEdit: (art: ArtifactRef) => void;
}

export function DeliverableRow({ art, onPreview, onReveal, onContinueEdit }: DeliverableRowProps) {
	const dirLabel = art.displayRoot || art.rootLabel || "";
	const metaParts = [dirLabel, art.bytes !== undefined ? formatFileSize(art.bytes) : ""].filter(Boolean);
	return (
		<div
			className="k-deliverable-row flex items-center justify-between gap-2.5 rounded-[var(--radius-md)] border-[0.5px] border-border bg-secondary px-2.5 py-2 transition-colors hover:border-border-strong hover:bg-accent"
			data-artifact-id={art.id}
			data-artifact-worker={art.workerSessionId}
		>
			<div className="flex min-w-0 flex-1 items-center gap-[9px]">
				<span
					className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] border-[0.5px] border-border bg-card text-[var(--text-secondary)]"
					aria-hidden="true"
				>
					<AppIcon icon={fileIconForName(art.label)} size={15} />
				</span>
				<div className="min-w-0 flex-1">
					<button
						type="button"
						className="k-deliverable-name block max-w-full truncate text-left font-medium text-[var(--text-strong)] transition-colors hover:text-control"
						title={`预览 ${art.fullPath ?? art.path}`}
						onClick={() => onPreview(art)}
					>
						{art.label}
					</button>
					{metaParts.length > 0 && (
						<div
							className="truncate text-[11px] tabular-nums text-muted-foreground"
							title={art.fullPath ?? art.path}
						>
							{metaParts.join(" · ")}
						</div>
					)}
				</div>
			</div>
			<div className="inline-flex shrink-0 items-center gap-0.5">
				<Button
					variant="ghost"
					size="icon-sm"
					className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
					title="预览"
					aria-label="预览"
					onClick={() => onPreview(art)}
				>
					<AppIcon icon={ViewIcon} size={14.5} />
				</Button>
				<Button
					variant="ghost"
					size="icon-sm"
					className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
					title="继续修改"
					aria-label="继续修改"
					onClick={() => onContinueEdit(art)}
				>
					<AppIcon icon={PencilEdit02Icon} size={14} />
				</Button>
				<Button
					variant="ghost"
					size="icon-sm"
					className="text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
					title="在文件夹中显示"
					aria-label={`定位 ${art.label}`}
					onClick={() => onReveal(art)}
				>
					<AppIcon icon={Folder01Icon} size={14.5} />
				</Button>
			</div>
		</div>
	);
}
