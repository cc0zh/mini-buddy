import Papa from "papaparse";

export interface ParsedTableData {
	headers: string[];
	rows: string[][];
	alignments?: Array<"left" | "center" | "right" | null>;
	totalRows: number;
	totalCols: number;
	truncatedRows: boolean;
	truncatedCols: boolean;
}

export interface TableParseLimits {
	maxRows?: number;
	maxCols?: number;
}

export const DEFAULT_TABLE_MAX_ROWS = 500;
export const DEFAULT_TABLE_MAX_COLS = 50;

function buildBoundedTable(
	headerRow: string[],
	dataRows: string[][],
	limits: TableParseLimits,
	alignments?: Array<"left" | "center" | "right" | null>,
): ParsedTableData {
	const maxRows = Math.max(1, limits.maxRows ?? DEFAULT_TABLE_MAX_ROWS);
	const maxCols = Math.max(1, limits.maxCols ?? DEFAULT_TABLE_MAX_COLS);

	const totalCols = Math.max(
		headerRow.length,
		alignments?.length ?? 0,
		dataRows.reduce((max, r) => Math.max(max, r.length), 0),
	);
	const colCount = Math.min(totalCols, maxCols);

	const headers: string[] = [];
	const outAlign: Array<"left" | "center" | "right" | null> | undefined = alignments ? [] : undefined;
	for (let c = 0; c < colCount; c++) {
		const h = (headerRow[c] ?? "").trim();
		headers.push(h || `列 ${c + 1}`);
		outAlign?.push(alignments?.[c] ?? null);
	}

	const totalRows = dataRows.length;
	const rows = dataRows.slice(0, maxRows).map((r) => {
		const padded: string[] = [];
		for (let c = 0; c < colCount; c++) {
			padded.push(r[c] ?? "");
		}
		return padded;
	});

	return {
		headers,
		rows,
		...(outAlign ? { alignments: outAlign } : {}),
		totalRows,
		totalCols,
		truncatedRows: totalRows > maxRows,
		truncatedCols: totalCols > maxCols,
	};
}

/**
 * RFC-4180-compatible CSV / TSV parser backed by `papaparse`, supporting quoted fields,
 * escaped quotes (""), embedded delimiters/newlines, BOM stripping, and bounded row/column limits.
 */
export function parseDelimitedTable(
	rawText: string,
	delimiter: "," | "\t",
	limits: TableParseLimits = {},
): ParsedTableData {
	const stripped = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
	const text = stripped.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const parsed = Papa.parse<string[]>(text, {
		delimiter,
		newline: "\n",
		header: false,
		skipEmptyLines: false,
	});
	const rawRows = parsed.data.map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? "")) : []));

	// Trim trailing completely empty lines
	while (rawRows.length > 0 && rawRows[rawRows.length - 1]!.every((cell) => cell.trim() === "")) {
		rawRows.pop();
	}

	if (rawRows.length === 0) {
		return {
			headers: [],
			rows: [],
			totalRows: 0,
			totalCols: 0,
			truncatedRows: false,
			truncatedCols: false,
		};
	}

	return buildBoundedTable(rawRows[0]!, rawRows.slice(1), limits);
}

function splitMarkdownRow(line: string): string[] {
	let trimmed = line.trim();
	if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
	if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
	const cells: string[] = [];
	let cur = "";
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i]!;
		if (ch === "\\" && trimmed[i + 1] === "|") {
			cur += "|";
			i++;
			continue;
		}
		if (ch === "|") {
			cells.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	cells.push(cur.trim());
	return cells;
}

function parseSeparatorCell(cell: string): "left" | "center" | "right" | null | undefined {
	const t = cell.trim();
	if (!/^:?-{3,}:?$/.test(t)) return undefined;
	const starts = t.startsWith(":");
	const ends = t.endsWith(":");
	if (starts && ends) return "center";
	if (ends) return "right";
	if (starts) return "left";
	return null;
}

/**
 * Parse a GFM pipe-style Markdown table into structured headers, alignments, and rows.
 * Returns null if the input does not contain a valid GFM table header + separator.
 */
export function parseMarkdownTable(markdown: string, limits: TableParseLimits = {}): ParsedTableData | null {
	const lines = markdown
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);

	if (lines.length < 2) return null;

	let headerIdx = -1;
	let alignments: Array<"left" | "center" | "right" | null> = [];
	for (let i = 0; i < lines.length - 1; i++) {
		const headerLine = lines[i]!;
		const sepLine = lines[i + 1]!;
		if (!headerLine.includes("|") || !sepLine.includes("-")) continue;
		const sepCells = splitMarkdownRow(sepLine);
		if (sepCells.length === 0) continue;
		const parsedAlign = sepCells.map(parseSeparatorCell);
		if (parsedAlign.every((a) => a !== undefined)) {
			headerIdx = i;
			alignments = parsedAlign as Array<"left" | "center" | "right" | null>;
			break;
		}
	}
	if (headerIdx < 0) return null;

	const headerCells = splitMarkdownRow(lines[headerIdx]!);
	const rawDataRows: string[][] = [];
	for (let i = headerIdx + 2; i < lines.length; i++) {
		const line = lines[i]!;
		if (!line.includes("|")) break;
		rawDataRows.push(splitMarkdownRow(line));
	}

	return buildBoundedTable(headerCells, rawDataRows, limits, alignments);
}
