import { FileCode2, FileJson, FileSpreadsheet, FileText, Globe, Table2 } from "lucide-react";

export function FileTypeIcon({ filename, size = 18 }: { filename: string; size?: number }) {
	const lower = filename.toLowerCase();
	if (lower.endsWith(".json")) {
		return (
			<span className="mb-file-badge tone-amber" aria-hidden="true">
				<FileJson size={size} strokeWidth={1.85} />
			</span>
		);
	}
	if (lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".txt")) {
		return (
			<span className="mb-file-badge tone-blue" aria-hidden="true">
				<FileText size={size} strokeWidth={1.85} />
			</span>
		);
	}
	if (lower.endsWith(".csv") || lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
		return (
			<span className="mb-file-badge tone-green" aria-hidden="true">
				{lower.endsWith(".csv") ? (
					<Table2 size={size} strokeWidth={1.85} />
				) : (
					<FileSpreadsheet size={size} strokeWidth={1.85} />
				)}
			</span>
		);
	}
	if (lower.endsWith(".html") || lower.endsWith(".htm")) {
		return (
			<span className="mb-file-badge tone-orange" aria-hidden="true">
				<Globe size={size} strokeWidth={1.85} />
			</span>
		);
	}
	if (/\.(ts|tsx|js|jsx|mjs|py|css|sql|ya?ml|toml|xml)$/.test(lower)) {
		return (
			<span className="mb-file-badge tone-purple" aria-hidden="true">
				<FileCode2 size={size} strokeWidth={1.85} />
			</span>
		);
	}
	return (
		<span className="mb-file-badge tone-neutral" aria-hidden="true">
			<FileText size={size} strokeWidth={1.85} />
		</span>
	);
}
