/**
 * Crisp folded-corner document SVG icons (OPC / Buddy style — zero pastel box wrapper).
 */

interface FileSpec {
	paperFill: string;
	paperStroke: string;
	foldFill: string;
	badgeBg: string;
	badgeText: string;
	glyph: "md" | "json" | "sheet" | "html" | "code" | "pdf" | "word" | "slide" | "text";
}

function resolveFileSpec(filename: string): FileSpec {
	const lower = filename.toLowerCase();
	if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
		return {
			paperFill: "#ffffff",
			paperStroke: "#d4dce8",
			foldFill: "#e4ecf7",
			badgeBg: "#2563eb",
			badgeText: "MD",
			glyph: "md",
		};
	}
	if (lower.endsWith(".json") || lower.endsWith(".jsonl")) {
		return {
			paperFill: "#ffffff",
			paperStroke: "#e7dbc5",
			foldFill: "#f5ebda",
			badgeBg: "#d97706",
			badgeText: "{}",
			glyph: "json",
		};
	}
	if (lower.endsWith(".csv") || lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
		return {
			paperFill: "#ffffff",
			paperStroke: "#cbe2d5",
			foldFill: "#dff2e7",
			badgeBg: "#168352",
			badgeText: lower.endsWith(".csv") ? "CSV" : "XLS",
			glyph: "sheet",
		};
	}
	if (lower.endsWith(".html") || lower.endsWith(".htm")) {
		return {
			paperFill: "#ffffff",
			paperStroke: "#ebd5c8",
			foldFill: "#f9e7dc",
			badgeBg: "#ea580c",
			badgeText: "HTML",
			glyph: "html",
		};
	}
	if (lower.endsWith(".pdf")) {
		return {
			paperFill: "#ffffff",
			paperStroke: "#ebd0d0",
			foldFill: "#f8e2e2",
			badgeBg: "#dc2626",
			badgeText: "PDF",
			glyph: "pdf",
		};
	}
	if (lower.endsWith(".docx") || lower.endsWith(".doc")) {
		return {
			paperFill: "#ffffff",
			paperStroke: "#cddcf0",
			foldFill: "#e0ecfa",
			badgeBg: "#1d4ed8",
			badgeText: "DOC",
			glyph: "word",
		};
	}
	if (lower.endsWith(".pptx") || lower.endsWith(".ppt")) {
		return {
			paperFill: "#ffffff",
			paperStroke: "#ecd4ca",
			foldFill: "#fae5dc",
			badgeBg: "#c2410c",
			badgeText: "PPT",
			glyph: "slide",
		};
	}
	if (/\.(ts|tsx|js|jsx|mjs|py|css|sql|ya?ml|toml|xml|sh|ps1)$/.test(lower)) {
		return {
			paperFill: "#ffffff",
			paperStroke: "#dad4ec",
			foldFill: "#ebe6f8",
			badgeBg: "#7c3aed",
			badgeText: "</>",
			glyph: "code",
		};
	}
	return {
		paperFill: "#ffffff",
		paperStroke: "#dcdfe6",
		foldFill: "#eceef2",
		badgeBg: "#64748b",
		badgeText: "TXT",
		glyph: "text",
	};
}

export function FileTypeIcon({ filename, size = 28 }: { filename: string; size?: number }) {
	const spec = resolveFileSpec(filename);
	const width = Math.round(size * 0.88);
	const height = size;

	return (
		<span className="mb-file-svg" style={{ width: `${width}px`, height: `${height}px` }} aria-hidden="true">
			<svg viewBox="0 0 32 36" width={width} height={height} fill="none" aria-hidden="true">
				{/* Folded document sheet */}
				<path
					d="M5 2.5h15.2L27.5 9.8V32a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 32V5A2.5 2.5 0 0 1 5 2.5Z"
					fill={spec.paperFill}
					stroke={spec.paperStroke}
					strokeWidth="1.4"
				/>
				<path d="M20 2.5V8.5a1.5 1.5 0 0 0 1.5 1.5h6L20 2.5Z" fill={spec.foldFill} />
				<path d="M20 2.5V8.5a1.5 1.5 0 0 0 1.5 1.5h6" stroke={spec.paperStroke} strokeWidth="1.2" />

				{/* Subtle body preview lines */}
				{spec.glyph === "sheet" ? (
					<g stroke={spec.badgeBg} strokeOpacity="0.45" strokeWidth="1.3">
						<rect x="7" y="12.5" width="16" height="8" rx="1.2" />
						<line x1="12.5" y1="12.5" x2="12.5" y2="20.5" />
						<line x1="7" y1="16.5" x2="23" y2="16.5" />
					</g>
				) : (
					<g stroke="#94a3b8" strokeOpacity="0.55" strokeWidth="1.5" strokeLinecap="round">
						<line x1="7.5" y1="13.5" x2="18.5" y2="13.5" />
						<line x1="7.5" y1="17.5" x2="22.5" y2="17.5" />
					</g>
				)}

				{/* Crisp bottom type pill */}
				<rect x="5.5" y="22.5" width="19" height="8.5" rx="2.5" fill={spec.badgeBg} />
				<text
					x="15"
					y="28.6"
					textAnchor="middle"
					fill="#ffffff"
					fontSize={spec.badgeText.length >= 4 ? "5.6" : "6.4"}
					fontWeight="700"
					fontFamily="system-ui, -apple-system, sans-serif"
					letterSpacing="0.02em"
				>
					{spec.badgeText}
				</text>
			</svg>
		</span>
	);
}
