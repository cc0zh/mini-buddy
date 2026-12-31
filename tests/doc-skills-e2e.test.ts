import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBuiltinSkillsDir } from "../src/host/resources.ts";
import { buildWorkerSystemPrompt } from "../src/secretary/prompts.ts";
import {
	createFileReadTool,
	createSkillReadTool,
	DEFAULT_MAX_SKILL_BYTES,
	loadTrustedSkillCatalog,
} from "../src/tools/index.ts";
import { buildSyntheticPdf } from "./helpers/synthetic-pdf.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function hasPython(): boolean {
	const r = spawnSync("python", ["--version"], { encoding: "utf8" });
	return r.status === 0;
}

function extractFirstCodeBlock(md: string, lang: string): string | undefined {
	const re = new RegExp(`\`\`\`${lang}\\r?\\n([\\s\\S]*?)\\r?\\n\`\`\``);
	return re.exec(md)?.[1];
}

afterEach(() => {
	for (const d of tempDirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

describe("document processing skills catalog & progressive disclosure", () => {
	it("discovers pdf, docx, xlsx, pptx skills under bundled resources without dumping full bodies into prompts", async () => {
		const dir = resolveBuiltinSkillsDir();
		expect(dir).toBeTruthy();
		const catalog = await loadTrustedSkillCatalog([dir!]);
		const names = catalog.map((s) => s.name);
		expect(names).toContain("pdf");
		expect(names).toContain("docx");
		expect(names).toContain("xlsx");
		expect(names).toContain("pptx");

		const skillRead = createSkillReadTool(catalog);
		for (const name of ["pdf", "docx", "xlsx", "pptx"]) {
			const res = await skillRead.execute(`s_${name}`, { name });
			expect(res.isError).toBeFalsy();
			expect(res.details.ok).toBe(true);
			expect(res.details.executable).toBe(false);
			expect(res.details.permissionsExpanded).toBe(false);
			expect(res.details.bytes!).toBeGreaterThan(200);
			expect(res.details.bytes!).toBeLessThan(DEFAULT_MAX_SKILL_BYTES);
			const text = (res.content[0] as { text: string }).text;
			expect(text).toContain("shell");
			expect(text).not.toContain("docs/pitfalls-index.md");
			expect(text).not.toContain("make.sh");
		}

		// Unknown skill rejected cleanly
		const unk = await skillRead.execute("unk", { name: "nonexistent-doc-skill" });
		expect(unk.isError).toBe(true);
		expect(unk.details.code).toBe("UNKNOWN_SKILL");

		// Worker system prompt stays compact (only one-line descriptions, not SKILL.md bodies!)
		const prompt = buildWorkerSystemPrompt({
			hasFileList: true,
			hasGlob: true,
			hasGrep: true,
			hasFileRead: true,
			hasCalculate: true,
			availableSkills: catalog.map((s) => ({ name: s.name, description: s.description })),
		});
		expect(prompt).toContain("skill_read");
		expect(prompt).not.toContain("xml.etree.ElementTree");
		expect(prompt).not.toContain("update_page_form_field_values");
	});
});

describe("document skill real round-trip verification", () => {
	it("verifies real PDF via file_read and runs embedded stdlib OOXML verification scripts for DOCX, XLSX, and PPTX", async () => {
		const root = makeTempDir("mb-doc-skills-");

		// 1. Real PDF read + revision check via built-in file_read
		const pdfPath = path.join(root, "项目汇报 2026.pdf");
		fs.writeFileSync(pdfPath, buildSyntheticPdf(["Q4 Summary Revenue 1200", "Action Items Owner Alice"]));
		const fileRead = createFileReadTool({ allowedRoots: [root] });
		const pdfRes = await fileRead.execute("pdf1", { path: "项目汇报 2026.pdf", pages: "1-2" });
		expect(pdfRes.isError).toBeFalsy();
		expect((pdfRes.content[0] as { text: string }).text).toContain("Q4 Summary Revenue 1200");
		expect((pdfRes.content[0] as { text: string }).text).toContain("Action Items Owner Alice");

		if (!hasPython()) {
			return;
		}

		// 2. Generate real valid synthetic DOCX, XLSX (with live =SUM formula), PPTX (with speaker notes) using Python stdlib
		const docxPath = path.join(root, "合同草稿.docx");
		const docxRevisedPath = path.join(root, "合同修订版.docx");
		const xlsxPath = path.join(root, "预算表.xlsx");
		const pptxPath = path.join(root, "演示文稿.pptx");

		const genScript = `
import sys, zipfile
from pathlib import Path

root = Path(sys.argv[1])

def make_docx(out, heading, amount):
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        zf.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        zf.writestr("word/document.xml", f'''<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>{heading}</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>项目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>研发</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>{amount}</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>''')

make_docx(root / "合同草稿.docx", "2026年度合作协议", "10000")
make_docx(root / "合同修订版.docx", "2026年度合作协议（修订）", "12500")

with zipfile.ZipFile(root / "预算表.xlsx", "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
    zf.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    zf.writestr("xl/workbook.xml", '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="预算" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>')
    zf.writestr("xl/_rels/workbook.xml.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
    zf.writestr("xl/worksheets/sheet1.xml", '''<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>科目</t></is></c><c r="B1" t="inlineStr"><is><t>预算</t></is></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>云服务</t></is></c><c r="B2"><v>400</v></c></row>
<row r="3"><c r="A3" t="inlineStr"><is><t>人力</t></is></c><c r="B3"><v>600</v></c></row>
<row r="4"><c r="A4" t="inlineStr"><is><t>合计</t></is></c><c r="B4"><f>SUM(B2:B3)</f><v>1000</v></c></row>
</sheetData></worksheet>''')

with zipfile.ZipFile(root / "演示文稿.pptx", "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/></Types>')
    zf.writestr("ppt/presentation.xml", '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"></p:presentation>')
    zf.writestr("ppt/slides/slide1.xml", '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>项目里程碑回顾</a:t></a:r></a:p><a:p><a:r><a:t>已完成核心检索与文档读取</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
    zf.writestr("ppt/notesSlides/notesSlide1.xml", '<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>备注：重点说明降级策略</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>')
`;
		const genRes = spawnSync("python", ["-X", "utf8", "-c", genScript, root], { encoding: "utf8" });
		expect(genRes.status, genRes.stderr).toBe(0);

		const skillsDir = resolveBuiltinSkillsDir()!;
		const docxPy = extractFirstCodeBlock(fs.readFileSync(path.join(skillsDir, "docx", "SKILL.md"), "utf8"), "python");
		const xlsxPy = extractFirstCodeBlock(fs.readFileSync(path.join(skillsDir, "xlsx", "SKILL.md"), "utf8"), "python");
		const pptxPy = extractFirstCodeBlock(fs.readFileSync(path.join(skillsDir, "pptx", "SKILL.md"), "utf8"), "python");
		expect(docxPy && xlsxPy && pptxPy).toBeTruthy();

		// Execute the exact SKILL.md snippet on original and revised DOCX
		const docxOrig = spawnSync("python", ["-X", "utf8", "-c", docxPy!, docxPath], { encoding: "utf8" });
		expect(docxOrig.status, docxOrig.stderr).toBe(0);
		expect(docxOrig.stdout).toContain("2026年度合作协议");
		expect(docxOrig.stdout).toContain("研发 | 10000");

		const docxRev = spawnSync("python", ["-X", "utf8", "-c", docxPy!, docxRevisedPath], { encoding: "utf8" });
		expect(docxRev.status, docxRev.stderr).toBe(0);
		expect(docxRev.stdout).toContain("修订");
		expect(docxRev.stdout).toContain("研发 | 12500");

		// Execute the exact SKILL.md snippet on XLSX
		const xlsxOut = spawnSync("python", ["-X", "utf8", "-c", xlsxPy!, xlsxPath], { encoding: "utf8" });
		expect(xlsxOut.status, xlsxOut.stderr).toBe(0);
		expect(xlsxOut.stdout).toContain("预算");
		expect(xlsxOut.stdout).toContain("formulas=1");
		expect(xlsxOut.stdout).toContain("SUM(B2:B3)");

		// Also verify xlsx/SKILL.md resolves xl/sharedStrings.xml Chinese cells (`t="s"`)
		const xlsxSharedPath = path.join(root, "共享字符串预算.xlsx");
		const genSharedScript = `
import sys, zipfile
from pathlib import Path
with zipfile.ZipFile(Path(sys.argv[1]), "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>')
    zf.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    zf.writestr("xl/workbook.xml", '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="共享表" sheetId="1" r:id="rId1" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></sheets></workbook>')
    zf.writestr("xl/sharedStrings.xml", '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>项目名称</t></si><si><t>云服务费用</t></si><si><t>总计</t></si></sst>')
    zf.writestr("xl/worksheets/sheet1.xml", '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>450</v></c></row><row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3"><f>SUM(B2:B2)</f><v>450</v></c></row></sheetData></worksheet>')
`;
		const gShared = spawnSync("python", ["-X", "utf8", "-c", genSharedScript, xlsxSharedPath], { encoding: "utf8" });
		expect(gShared.status, gShared.stderr).toBe(0);
		const xlsxSharedOut = spawnSync("python", ["-X", "utf8", "-c", xlsxPy!, xlsxSharedPath], { encoding: "utf8" });
		expect(xlsxSharedOut.status, xlsxSharedOut.stderr).toBe(0);
		expect(xlsxSharedOut.stdout).toContain("A1=项目名称");
		expect(xlsxSharedOut.stdout).toContain("A2=云服务费用");
		expect(xlsxSharedOut.stdout).toContain("A3=总计");
		expect(xlsxSharedOut.stdout).toContain("450 [=SUM(B2:B2)]");

		// Execute the exact SKILL.md snippet on PPTX
		const pptxOut = spawnSync("python", ["-X", "utf8", "-c", pptxPy!, pptxPath], { encoding: "utf8" });
		expect(pptxOut.status, pptxOut.stderr).toBe(0);
		expect(pptxOut.stdout).toContain("Total slides: 1");
		expect(pptxOut.stdout).toContain("项目里程碑回顾");
		expect(pptxOut.stdout).toContain("备注：重点说明降级策略");
	}, 30_000);

	it("validates every PowerShell code block in document SKILL.md files under Windows PowerShell 5.1", () => {
		if (process.platform !== "win32") return;
		const skillsDir = resolveBuiltinSkillsDir()!;
		for (const name of ["pdf", "docx", "xlsx", "pptx"]) {
			const md = fs.readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8");
			const psBlocks = [...md.matchAll(/```powershell\r?\n([\s\S]*?)\r?\n```/g)].map((m) => m[1]);
			for (const script of psBlocks) {
				const psRes = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
					encoding: "utf8",
				});
				expect(psRes.status, `${name} SKILL.md PS 5.1 failed: ${psRes.stderr}`).toBe(0);
			}
		}
	}, 30_000);
});
