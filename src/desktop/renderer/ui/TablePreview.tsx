import { Csv01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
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
		<div className="k-table-preview" data-testid="table-preview">
			<div className="k-preview-toolbar">
				<div className="k-preview-toolbar-left">
					<span className="k-badge is-neutral" data-testid="table-summary-badge">
						<AppIcon icon={Csv01Icon} size={12.5} />
						<span>
							{format.toUpperCase()} · {parsed.totalRows} 行 × {parsed.totalCols} 列
						</span>
					</span>
				</div>
				<div className="k-preview-toolbar-right">
					<div className="k-segmented is-compact">
						<button
							type="button"
							className={`k-seg-btn${mode === "table" ? " is-active" : ""}`}
							onClick={() => setMode("table")}
						>
							表格
						</button>
						<button
							type="button"
							className={`k-seg-btn${mode === "raw" ? " is-active" : ""}`}
							onClick={() => setMode("raw")}
						>
							原文
						</button>
					</div>
				</div>
			</div>

			{mode === "raw" ? (
				<pre className="k-preview-pre">{rawContent}</pre>
			) : parsed.headers.length === 0 ? (
				<div className="k-empty-inline">表格文件为空。</div>
			) : (
				<>
					<div className="k-preview-search">
						<AppIcon icon={Search01Icon} size={13} className="k-tone-muted k-shrink-0" />
						<input
							type="text"
							placeholder="筛选表格行…"
							aria-label="筛选表格行"
							value={filter}
							onChange={(e) => setFilter(e.target.value)}
						/>
					</div>

					<div className="k-table-wrap">
						<table className="k-data-table" data-testid="table-preview-grid">
							<thead>
								<tr>
									<th className="k-table-rownum">#</th>
									{keyedHeaders.map((header) => (
										<th key={header.id}>{header.label}</th>
									))}
								</tr>
							</thead>
							<tbody>
								{visibleRows.length === 0 ? (
									<tr>
										<td colSpan={keyedHeaders.length + 1} className="k-table-empty">
											无匹配行
										</td>
									</tr>
								) : (
									visibleRows.map((row) => (
										<tr key={row.id}>
											<td className="k-table-rownum">{row.rowNumber}</td>
											{row.cells.map((cell) => (
												<td key={cell.id} title={cell.value}>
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
						<div className="k-hint">
							表格较大，已按只读安全上限展示前 {parsed.rows.length} 行 × {parsed.headers.length} 列。
						</div>
					)}
				</>
			)}
		</div>
	);
}
