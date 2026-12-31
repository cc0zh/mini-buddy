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
		const lines = text ? text.split("\n") : [];
		const pageHeight = Math.max(792, 60 + lines.length * 14);
		const escaped = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
		const streamBody =
			lines.length > 0
				? `BT\n/F1 10 Tf\n36 ${pageHeight - 30} Td\n12 TL\n${lines.map((l, idx) => (idx === 0 ? `(${escaped(l)}) Tj` : `T* (${escaped(l)}) Tj`)).join("\n")}\nET\n`
				: "";
		const streamLen = Buffer.byteLength(streamBody, "latin1");
		objects.push(
			`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 ${pageHeight}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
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

/**
 * Pure-TS generator for a non-embedded Type0/CID PDF (default `STSong-Light` + `UniGB-UCS2-H`,
 * matching ReportLab's `UnicodeCIDFont('STSong-Light')`). Requires NO Python/font files.
 */
export function buildSyntheticCidPdf(
	pageLines: readonly (readonly string[])[],
	options: { baseFont?: string; encoding?: string } = {},
): Buffer {
	const baseFont = options.baseFont ?? "STSong-Light";
	const encoding = options.encoding ?? "UniGB-UCS2-H";
	const encodeUtf16BeHex = (s: string): string => {
		const parts: string[] = [];
		for (let i = 0; i < s.length; i++) {
			parts.push(s.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0"));
		}
		return parts.join("");
	};

	const objects: string[] = [];
	const pageObjNums = pageLines.map((_, i) => 5 + i * 2);
	objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	objects.push(
		`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageLines.length} >>\nendobj\n`,
	);
	objects.push(
		`3 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /${baseFont} /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> >>\nendobj\n`,
	);
	objects.push(
		`4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /${baseFont} /Encoding /${encoding} /DescendantFonts [3 0 R] >>\nendobj\n`,
	);

	for (let i = 0; i < pageLines.length; i++) {
		const pageNum = 5 + i * 2;
		const contentNum = pageNum + 1;
		const lines = pageLines[i]!;
		const pageHeight = Math.max(792, 60 + lines.length * 18);
		const streamBody =
			lines.length > 0
				? `BT\n/F1 12 Tf\n36 ${pageHeight - 36} Td\n16 TL\n${lines.map((l, idx) => (idx === 0 ? `<${encodeUtf16BeHex(l)}> Tj` : `T* <${encodeUtf16BeHex(l)}> Tj`)).join("\n")}\nET\n`
				: "";
		const streamLen = Buffer.byteLength(streamBody, "latin1");
		objects.push(
			`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 ${pageHeight}] /Resources << /Font << /F1 4 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`,
		);
		objects.push(`${contentNum} 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamBody}endstream\nendobj\n`);
	}

	let body = "%PDF-1.4\n";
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
