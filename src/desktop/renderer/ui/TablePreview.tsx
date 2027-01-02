import { Csv01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { cn } from "@/lib/utils.ts";
import { parseDelimitedTable } from "../../shared/preview-parsers.ts";
import { AppIcon } from "./Icon.tsx";

interface TablePreviewProps {
	rawContent: string;
	format: "csv" | "tsv";
}

export function TablePreview({ rawContent, format }: TablePreviewProps) {
	const [mode, setMode] = useState<"table" | "raw">("table");
	const [filter, setFilter] = useState("");

	const parsed = useMemo(() => {
		return parseDelimitedTable(rawContent, format === "tsv" ? "\t" : ",");
	}, [rawContent, format]);

	const keyedHeaders = useMemo(
		() => parsed.headers.map((label, colPos) => ({ id: `col-${colPos}-${label}`, label })),
		[parsed.headers],
	);

	const visibleRows = useMemo(() => {
		const q = filter.trim().toLowerCase();
		const rowsWithIds = parsed.rows.map((cells, rowPos) => ({
			id: `row-${rowPos + 1}`,
			rowNumber: rowPos + 1,
			cells: cells.map((value, colPos) => ({ id: `cell-${rowPos + 1}-${colPos + 1}`, value })),
		}));
		if (!q) return rowsWithIds;
		return rowsWithIds.filter((row) => row.cells.some((cell) => cell.value.toLowerCase().includes(q)));
	}, [parsed.rows, filter]);

	return (
		<div className="flex flex-col gap-2.5" data-testid="table-preview">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="inline-flex items-center gap-1.5">
					<Badge variant="secondary" data-testid="table-summary-badge">
						<AppIcon icon={Csv01Icon} size={12.5} />
						<span>
							{format.toUpperCase()} · {parsed.totalRows} 行 × {parsed.totalCols} 列
						</span>
					</Badge>
				</div>
				<div className="inline-flex items-center gap-1.5">
					<div className="inline-flex items-center gap-0.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary p-[1.5px]">
						<button
							type="button"
							className={cn(
								"inline-flex h-5 items-center gap-1 rounded-[4px] px-[7px] text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
								mode === "table" &&
									"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
							)}
							onClick={() => setMode("table")}
						>
							表格
						</button>
						<button
							type="button"
							className={cn(
								"inline-flex h-5 items-center gap-1 rounded-[4px] px-[7px] text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)] transition-colors hover:text-[var(--text-strong)]",
								mode === "raw" &&
									"border-[length:var(--border-width)] border-border bg-card text-[var(--text-strong)] shadow-[0_1px_2px_rgba(0,0,0,0.05)]",
							)}
							onClick={() => setMode("raw")}
						>
							原文
						</button>
					</div>
				</div>
			</div>

			{mode === "raw" ? (
				<pre className="m-0 rounded-[var(--radius-md)] border-[length:var(--border-width)] border-border bg-[var(--code-bg)] px-3 py-2.5 font-mono text-[calc(var(--ui-px)-1px)] leading-[1.55] break-words whitespace-pre-wrap">
					{rawContent}
				</pre>
			) : parsed.headers.length === 0 ? (
				<div className="px-4 py-6 text-center text-[calc(var(--ui-px)-0.5px)] text-muted-foreground">
					表格文件为空。
				</div>
			) : (
				<>
					<div className="flex items-center gap-1.5 rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-secondary px-[9px] py-[5px]">
						<AppIcon icon={Search01Icon} size={13} className="shrink-0 text-muted-foreground" />
						<input
							type="text"
							className="min-w-0 flex-1 border-0 bg-transparent text-[calc(var(--ui-px)-1px)] text-foreground outline-none placeholder:text-muted-foreground"
							placeholder="筛选表格行…"
							aria-label="筛选表格行"
							value={filter}
							onChange={(e) => setFilter(e.target.value)}
						/>
					</div>

					<div className="w-full overflow-x-auto rounded-[var(--radius-sm)] border-[length:var(--border-width)] border-border bg-card">
						<table
							className="w-full border-collapse text-[calc(var(--ui-px)-1px)] tabular-nums"
							data-testid="table-preview-grid"
						>
							<thead>
								<tr>
									<th className="sticky top-0 w-[34px] border-r-[length:var(--border-width)] border-b-[length:var(--border-width)] border-border bg-secondary px-2.5 py-1.5 text-right align-top font-semibold text-muted-foreground select-none">
										#
									</th>
									{keyedHeaders.map((header) => (
										<th
											key={header.id}
											className="sticky top-0 max-w-[260px] truncate border-r-[length:var(--border-width)] border-b-[length:var(--border-width)] border-border bg-secondary px-2.5 py-1.5 text-left align-top font-semibold text-[var(--text-strong)] last:border-r-0"
										>
											{header.label}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{visibleRows.length === 0 ? (
									<tr>
										<td colSpan={keyedHeaders.length + 1} className="p-4 text-center text-muted-foreground">
											无匹配行
										</td>
									</tr>
								) : (
									visibleRows.map((row) => (
										<tr key={row.id} className="group/row hover:bg-accent">
											<td className="w-[34px] border-r-[length:var(--border-width)] border-b-[length:var(--border-width)] border-border bg-secondary px-2.5 py-1.5 text-right align-top text-muted-foreground select-none group-last/row:border-b-0">
												{row.rowNumber}
											</td>
											{row.cells.map((cell) => (
												<td
													key={cell.id}
													title={cell.value}
													className="max-w-[260px] truncate border-r-[length:var(--border-width)] border-b-[length:var(--border-width)] border-border px-2.5 py-1.5 text-left align-top last:border-r-0 group-last/row:border-b-0"
												>
													{cell.value}
												</td>
											))}
										</tr>
									))
								)}
							</tbody>
						</table>
					</div>

					{(parsed.truncatedRows || parsed.truncatedCols) && (
						<div className="text-[calc(var(--ui-px)-1px)] text-muted-foreground">
							表格较大，已按只读安全上限展示前 {parsed.rows.length} 行 × {parsed.headers.length} 列。
						</div>
					)}
				</>
			)}
		</div>
	);
}
