import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopController } from "../src/desktop/main/controller.ts";
import { parseMermaidDiagram } from "../src/desktop/shared/mermaid-render.ts";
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

	it("parses flowchart, sequence, pie, and state Mermaid diagrams into SVG scenes", () => {
		const flow = parseMermaidDiagram(`
flowchart LR
  A[User Request] --> B{Secretary}
  B -->|Delegate| C[Worker Browser]
  C --> D((Result))
`);
		expect(flow.ok).toBe(true);
		if (flow.ok) {
			expect(flow.scene.kind).toBe("flowchart");
			expect(flow.scene.nodes.length).toBe(4);
			expect(flow.scene.edges.length).toBe(3);
			expect(flow.scene.width).toBeGreaterThan(0);
			expect(flow.scene.height).toBeGreaterThan(0);
		}

		const seq = parseMermaidDiagram(`
sequenceDiagram
  User->>Secretary: Inspect docs
  Secretary->>Worker: Run browser tool
  Worker-->>Secretary: Extracted summary
`);
		expect(seq.ok).toBe(true);
		if (seq.ok) {
			expect(seq.scene.kind).toBe("sequence");
			expect(seq.scene.lifelines?.length).toBe(3);
			expect(seq.scene.edges.length).toBe(3);
		}

		const pie = parseMermaidDiagram(`
pie title Budget Split
  "Compute" : 60
  "Storage" : 40
`);
		expect(pie.ok).toBe(true);
		if (pie.ok) {
			expect(pie.scene.kind).toBe("pie");
			expect(pie.scene.title).toBe("Budget Split");
			expect(pie.scene.pieSlices?.length).toBe(2);
		}

		const state = parseMermaidDiagram(`
stateDiagram-v2
  [*] --> Idle
  Idle --> Running : start
  Running --> [*]
`);
		expect(state.ok).toBe(true);
		if (state.ok) {
			expect(state.scene.kind).toBe("state");
			expect(state.scene.nodes.length).toBeGreaterThanOrEqual(3);
		}

		const invalid = parseMermaidDiagram("gantt\n  title Unsupported");
		expect(invalid.ok).toBe(false);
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
