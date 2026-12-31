/** Pure-TS helper to generate valid minimal multi-page synthetic PDFs for tests. */
export function buildSyntheticPdf(pageTexts: readonly string[]): Buffer {
	const objects: string[] = [];
	objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	const pageObjNums: number[] = [];
	for (let i = 0; i < pageTexts.length; i++) {
		pageObjNums.push(4 + i * 2);
	}
	objects.push(
		`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageTexts.length} >>\nendobj\n`,
	);
	objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");

	for (let i = 0; i < pageTexts.length; i++) {
		const pageNum = 4 + i * 2;
		const contentNum = pageNum + 1;
		const text = pageTexts[i]!;
		const streamBody = text
			? `BT\n/F1 12 Tf\n72 720 Td\n(${text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")}) Tj\nET\n`
			: "";
		const streamLen = Buffer.byteLength(streamBody, "latin1");
		objects.push(
			`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
		);
		objects.push(`${contentNum} 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamBody}endstream\nendobj\n`);
	}

	const header = "%PDF-1.4\n";
	let body = header;
	const offsets: number[] = [0];
	for (const obj of objects) {
		offsets.push(Buffer.byteLength(body, "latin1"));
		body += obj;
	}
	const xrefPos = Buffer.byteLength(body, "latin1");
	body += `xref\n0 ${objects.length + 1}\n`;
	body += "0000000000 65535 f \n";
	for (let i = 1; i < offsets.length; i++) {
		body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	}
	body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
	return Buffer.from(body, "latin1");
}
