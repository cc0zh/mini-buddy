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

/**
 * RFC-4180-compatible CSV / TSV parser supporting quoted fields, escaped quotes (""),
 * embedded delimiters/newlines, BOM stripping, and bounded row/column limits.
 */
export function parseDelimitedTable(
	rawText: string,
	delimiter: "," | "\t",
	limits: TableParseLimits = {},
): ParsedTableData {
	const maxRows = Math.max(1, limits.maxRows ?? DEFAULT_TABLE_MAX_ROWS);
	const maxCols = Math.max(1, limits.maxCols ?? DEFAULT_TABLE_MAX_COLS);
	const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

	const rawRows: string[][] = [];
	let currentRow: string[] = [];
	let field = "";
	let inQuotes = false;
	let i = 0;

	while (i < text.length) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 2;
					continue;
				}
				inQuotes = false;
				i++;
				continue;
			}
			field += ch;
			i++;
			continue;
		}

		if (ch === '"' && field.length === 0) {
			inQuotes = true;
			i++;
			continue;
		}
		if (ch === delimiter) {
			currentRow.push(field);
			field = "";
			i++;
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			currentRow.push(field);
			field = "";
			rawRows.push(currentRow);
			currentRow = [];
			if (ch === "\r" && text[i + 1] === "\n") i += 2;
			else i++;
			continue;
		}
		field += ch;
		i++;
	}

	if (field.length > 0 || currentRow.length > 0) {
		currentRow.push(field);
		rawRows.push(currentRow);
	}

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

	const totalCols = rawRows.reduce((max, r) => Math.max(max, r.length), 0);
	const colCount = Math.min(totalCols, maxCols);
	const truncatedCols = totalCols > maxCols;

	const headerRow = rawRows[0]!;
	const headers: string[] = [];
	for (let c = 0; c < colCount; c++) {
		const h = (headerRow[c] ?? "").trim();
		headers.push(h || `列 ${c + 1}`);
	}

	const dataRows = rawRows.slice(1);
	const totalRows = dataRows.length;
	const truncatedRows = totalRows > maxRows;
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
		totalRows,
		totalCols,
		truncatedRows,
		truncatedCols,
	};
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
	const maxRows = Math.max(1, limits.maxRows ?? DEFAULT_TABLE_MAX_ROWS);
	const maxCols = Math.max(1, limits.maxCols ?? DEFAULT_TABLE_MAX_COLS);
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

	const totalCols = Math.max(
		headerCells.length,
		alignments.length,
		rawDataRows.reduce((m, r) => Math.max(m, r.length), 0),
	);
	const colCount = Math.min(totalCols, maxCols);
	const headers: string[] = [];
	const outAlign: Array<"left" | "center" | "right" | null> = [];
	for (let c = 0; c < colCount; c++) {
		headers.push(headerCells[c] || `列 ${c + 1}`);
		outAlign.push(alignments[c] ?? null);
	}

	const totalRows = rawDataRows.length;
	const rows = rawDataRows.slice(0, maxRows).map((r) => {
		const padded: string[] = [];
		for (let c = 0; c < colCount; c++) {
			padded.push(r[c] ?? "");
		}
		return padded;
	});

	return {
		headers,
		rows,
		alignments: outAlign,
		totalRows,
		totalCols,
		truncatedRows: totalRows > maxRows,
		truncatedCols: totalCols > maxCols,
	};
}
