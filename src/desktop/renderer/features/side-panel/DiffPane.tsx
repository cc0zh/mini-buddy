import type { DiffLine } from "../../../shared/contracts.ts";
import { DiffView } from "../../ui/DiffView.tsx";

interface DiffPaneProps {
	title: string;
	targetPath?: string;
	diffLines: DiffLine[];
}

export function DiffPane({ title, targetPath, diffLines }: DiffPaneProps) {
	return (
		<section
			className="flex min-h-0 flex-1 flex-col overflow-hidden"
			data-testid="diff-pane"
			aria-label={`变更对比 ${title}`}
		>
			{targetPath && (
				<div className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-b-[length:var(--border-width)] border-border bg-card py-[5px] pr-2.5 pl-3">
					<div
						className="min-w-0 flex-1 truncate text-[11.5px] tabular-nums text-muted-foreground"
						title={targetPath}
					>
						{targetPath}
					</div>
				</div>
			)}
			<div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3">
				<DiffView lines={diffLines} defaultExpanded />
			</div>
		</section>
	);
}
