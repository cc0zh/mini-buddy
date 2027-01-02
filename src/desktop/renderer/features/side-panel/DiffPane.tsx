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
			{targetPath && (
				<div className="k-pane-meta-bar">
					<div className="k-pane-meta" title={targetPath}>
						{targetPath}
					</div>
				</div>
			)}
			<div className="k-pane-body">
				<DiffView lines={diffLines} defaultExpanded />
			</div>
		</section>
	);
}
