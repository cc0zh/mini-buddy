import type { DiffLine } from "../../../shared/contracts.ts";
import { DiffView } from "../../ui/DiffView.tsx";

interface DiffPaneProps {
	title: string;
	targetPath?: string;
	diffLines: DiffLine[];
}

export function DiffPane({ title, targetPath, diffLines }: DiffPaneProps) {
	return (
		<section className="k-pane" data-testid="diff-pane" aria-label={`变更对比 ${title}`}>
			<div className="k-pane-head">
				<div className="k-pane-head-text">
					<div className="k-pane-title" title={title}>
						{title}
					</div>
					{targetPath && (
						<div className="k-pane-meta" title={targetPath}>
							{targetPath}
						</div>
					)}
				</div>
			</div>
			<div className="k-pane-body">
				<DiffView lines={diffLines} defaultExpanded />
			</div>
		</section>
	);
}
