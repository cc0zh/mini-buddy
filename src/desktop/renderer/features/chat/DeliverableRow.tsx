import { Folder01Icon, PencilEdit02Icon, ViewIcon } from "@hugeicons/core-free-icons";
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
		<div className="mb-deliverable-row" data-artifact-id={art.id} data-artifact-worker={art.workerSessionId}>
			<div className="mb-deliverable-main">
				<span className="mb-deliverable-icon" aria-hidden="true">
					<AppIcon icon={fileIconForName(art.label)} size={15} />
				</span>
				<div className="mb-deliverable-info">
					<button
						type="button"
						className="mb-deliverable-name"
						title={`预览 ${art.fullPath ?? art.path}`}
						onClick={() => onPreview(art)}
					>
						{art.label}
					</button>
					{metaParts.length > 0 && (
						<div className="mb-deliverable-meta" title={art.fullPath ?? art.path}>
							{metaParts.join(" · ")}
						</div>
					)}
				</div>
			</div>
			<div className="mb-deliverable-actions">
				<button type="button" className="mb-icon-btn" title="预览" aria-label="预览" onClick={() => onPreview(art)}>
					<AppIcon icon={ViewIcon} size={14.5} />
				</button>
				<button
					type="button"
					className="mb-icon-btn"
					title="继续修改"
					aria-label="继续修改"
					onClick={() => onContinueEdit(art)}
				>
					<AppIcon icon={PencilEdit02Icon} size={14} />
				</button>
				<button
					type="button"
					className="mb-icon-btn"
					title="在文件夹中显示"
					aria-label={`定位 ${art.label}`}
					onClick={() => onReveal(art)}
				>
					<AppIcon icon={Folder01Icon} size={14.5} />
				</button>
			</div>
		</div>
	);
}
