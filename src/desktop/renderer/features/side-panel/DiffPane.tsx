import type { DiffLine } from "../../../shared/contracts.ts";
import { DiffView } from "../../ui/DiffView.tsx";

interface DiffPaneProps {
	title: string;
	targetPath?: string;
	diffLines: DiffLine[];
}

export function DiffPane({ title, targetPath, diffLines }: DiffPaneProps) {
	return (
		<section className="mb-pane" data-testid="diff-pane" aria-label={`变更对比 ${title}`}>
			<div className="mb-pane-head">
				<div className="mb-pane-head-text">
					<div className="mb-pane-title" title={title}>
						{title}
					</div>
					{targetPath && (
						<div className="mb-pane-meta" title={targetPath}>
							{targetPath}
						</div>
					)}
				</div>
			</div>
			<div className="mb-pane-body">
				<DiffView lines={diffLines} defaultExpanded />
			</div>
		</section>
	);
}
