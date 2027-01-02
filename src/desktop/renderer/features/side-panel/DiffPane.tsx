import { Folder01Icon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button.tsx";
import type { DiffLine } from "../../../shared/contracts.ts";
import { DiffView } from "../../ui/DiffView.tsx";
import { AppIcon } from "../../ui/Icon.tsx";

interface DiffPaneProps {
	title: string;
	targetPath?: string;
	diffLines: DiffLine[];
	onRevealPath?: (targetPath: string) => void;
}

export function DiffPane({ title, targetPath, diffLines, onRevealPath }: DiffPaneProps) {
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
					{onRevealPath && (
						<Button
							variant="ghost"
							size="xs"
							className="h-6 shrink-0 gap-1 px-1.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-strong)]"
							title="在文件夹中显示"
							onClick={() => onRevealPath(targetPath)}
						>
							<AppIcon icon={Folder01Icon} size={13} />
							<span>在文件夹中显示</span>
						</Button>
					)}
				</div>
			)}
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden p-3">
				<DiffView lines={diffLines} filePath={targetPath} defaultExpanded fillHeight />
			</div>
		</section>
	);
}
