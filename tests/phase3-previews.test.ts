import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopController } from "../src/desktop/main/controller.ts";
import {
	detectMermaidDiagramKind,
	MAX_MERMAID_SOURCE_CHARS,
	sanitizeMermaidSvg,
	validateMermaidSource,
} from "../src/desktop/shared/mermaid-render.ts";
import { parseDelimitedTable, parseMarkdownTable } from "../src/desktop/shared/preview-parsers.ts";
import { buildSyntheticPdf } from "./helpers/synthetic-pdf.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe("Phase 3: Read-only previews (PDF / Table / Mermaid)", () => {
	it("parses RFC-4180 CSV and TSV tables with quotes, escapes, BOM, and truncation bounds", () => {
		const csv = '\uFEFFName,Role,"Notes, Extra"\r\n"Alice","Engineer","Says ""hi"", ok"\r\nBob,PM,Simple\n';
		const parsed = parseDelimitedTable(csv, ",");
		expect(parsed.headers).toEqual(["Name", "Role", "Notes, Extra"]);
		expect(parsed.rows).toEqual([
			["Alice", "Engineer", 'Says "hi", ok'],
			["Bob", "PM", "Simple"],
		]);
		expect(parsed.totalRows).toBe(2);
		expect(parsed.totalCols).toBe(3);
		expect(parsed.truncatedRows).toBe(false);

		const tsv = "colA\tcolB\n1\t2\n3\t4\n5\t6\n";
		const parsedTsv = parseDelimitedTable(tsv, "\t", { maxRows: 2 });
		expect(parsedTsv.headers).toEqual(["colA", "colB"]);
		expect(parsedTsv.rows).toHaveLength(2);
		expect(parsedTsv.totalRows).toBe(3);
		expect(parsedTsv.truncatedRows).toBe(true);

		const multiLineCsv = 'A,B,C\n"line1\nline2",val2,val3\n';
		const parsedMulti = parseDelimitedTable(multiLineCsv, ",", { maxCols: 2 });
		expect(parsedMulti.headers).toEqual(["A", "B"]);
		expect(parsedMulti.rows).toEqual([["line1\nline2", "val2"]]);
		expect(parsedMulti.totalCols).toBe(3);
		expect(parsedMulti.truncatedCols).toBe(true);
	});

	it("parses GFM Markdown tables", () => {
		const md = "| Metric | Value |\n| --- | ---: |\n| Latency | 42ms |\n| Pass Rate | 100% |";
		const table = parseMarkdownTable(md);
		expect(table).not.toBeNull();
		expect(table?.headers).toEqual(["Metric", "Value"]);
		expect(table?.rows).toEqual([
			["Latency", "42ms"],
			["Pass Rate", "100%"],
		]);
	});

	it("validates Mermaid diagrams, detects diagram kinds, and sanitizes SVG output", () => {
		const flow = validateMermaidSource(`
flowchart LR
  A[User Request] --> B{Secretary}
  B -->|Delegate| C[Worker Browser]
  C --> D((Result))
`);
		expect(flow.ok).toBe(true);
		if (flow.ok) {
			expect(flow.kind).toBe("flowchart");
		}

		expect(detectMermaidDiagramKind("sequenceDiagram\n  User->>Secretary: Inspect docs")).toBe("sequence");
		expect(detectMermaidDiagramKind('pie title Budget Split\n  "Compute" : 60')).toBe("pie");
		expect(detectMermaidDiagramKind("stateDiagram-v2\n  [*] --> Idle")).toBe("state");
		expect(detectMermaidDiagramKind("gantt\n  title Roadmap")).toBe("gantt");
		expect(detectMermaidDiagramKind("---\ntitle: Demo\n---\nclassDiagram\n  A <|-- B")).toBe("class");

		expect(validateMermaidSource("").ok).toBe(false);
		expect(validateMermaidSource("%% only comment\n").ok).toBe(false);
		expect(validateMermaidSource("a".repeat(MAX_MERMAID_SOURCE_CHARS + 1)).ok).toBe(false);

		const dirtySvg =
			'<svg onload="alert(1)"><script>alert(1)</script><a href="javascript:alert(1)"><text onclick="x()">hi</text></a></svg>';
		const cleanSvg = sanitizeMermaidSvg(dirtySvg);
		expect(cleanSvg).not.toContain("<script");
		expect(cleanSvg).not.toContain("onload=");
		expect(cleanSvg).not.toContain("onclick=");
		expect(cleanSvg).not.toContain("javascript:");
		expect(cleanSvg).toContain("<svg");
		expect(cleanSvg).toContain("hi");
	});

	it("returns structured read-only preview payloads for PDF, CSV, TSV, Mermaid, and Markdown via DesktopController", async () => {
		const userDataDir = makeTempDir("mb-preview-data-");
		const workDir = makeTempDir("mb-preview-work-");

		const pdfPath = path.join(workDir, "brief.pdf");
		fs.writeFileSync(
			pdfPath,
			buildSyntheticPdf(["Quarterly Architecture Brief\nPage 1 summary line", "Page 2 Appendix\nAll checks passed"]),
		);

		const csvPath = path.join(workDir, "metrics.csv");
		fs.writeFileSync(csvPath, "service,status,latency_ms\napi,ok,18\nworker,ok,32\n");

		const tsvPath = path.join(workDir, "scores.tsv");
		fs.writeFileSync(tsvPath, "item\tscore\nalpha\t98\n");

		const mmdPath = path.join(workDir, "flow.mmd");
		fs.writeFileSync(mmdPath, "flowchart TD\n  Start --> Preview\n");

		const mdPath = path.join(workDir, "notes.md");
		fs.writeFileSync(mdPath, "# Notes\n\n| A | B |\n| - | - |\n| 1 | 2 |\n");

		const controller = new DesktopController({
			userDataDir,
			onPush: () => {},
		});

		try {
			const saveRes = await controller.saveConfig({
				baseUrl: "http://127.0.0.1:9/v1",
				modelId: "test-model",
				readDirs: [workDir],
			});
			expect(saveRes.ok).toBe(true);

			const pdfRes = await controller.previewArtifact(pdfPath);
			expect(pdfRes.ok).toBe(true);
			if (pdfRes.ok) {
				expect(pdfRes.contentKind).toBe("pdf");
				expect(pdfRes.pdfTotalPages).toBe(2);
				expect(pdfRes.pdfPages).toHaveLength(2);
				expect(pdfRes.pdfPages?.[0]?.text).toContain("Quarterly Architecture Brief");
				expect(pdfRes.pdfPages?.[1]?.text).toContain("Page 2 Appendix");
			}

			const csvRes = await controller.previewArtifact(csvPath);
			expect(csvRes.ok).toBe(true);
			if (csvRes.ok) {
				expect(csvRes.contentKind).toBe("table");
				expect(csvRes.tableFormat).toBe("csv");
				expect(csvRes.content).toContain("service,status,latency_ms");
			}

			const tsvRes = await controller.previewArtifact(tsvPath);
			expect(tsvRes.ok).toBe(true);
			if (tsvRes.ok) {
				expect(tsvRes.contentKind).toBe("table");
				expect(tsvRes.tableFormat).toBe("tsv");
				expect(tsvRes.content).toContain("item\tscore");
			}

			const mmdRes = await controller.previewArtifact(mmdPath);
			expect(mmdRes.ok).toBe(true);
			if (mmdRes.ok) {
				expect(mmdRes.contentKind).toBe("mermaid");
				expect(mmdRes.content).toContain("Start --> Preview");
			}

			const mdRes = await controller.previewArtifact(mdPath);
			expect(mdRes.ok).toBe(true);
			if (mdRes.ok) {
				expect(mdRes.contentKind).toBe("markdown");
				expect(mdRes.content).toContain("# Notes");
			}
		} finally {
			await controller.dispose();
		}
	});
});
