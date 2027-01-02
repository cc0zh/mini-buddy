import {
	Csv01Icon,
	Doc01Icon,
	DocumentCodeIcon,
	File01Icon,
	File02Icon,
	FileScriptIcon,
	Image01Icon,
	Pdf01Icon,
	Ppt01Icon,
	Xls01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";

export interface AppIconProps {
	icon: IconSvgElement;
	size?: number;
	strokeWidth?: number;
	className?: string;
	"aria-hidden"?: boolean;
}

export function AppIcon({
	icon,
	size = 15,
	strokeWidth = 1.65,
	className,
	"aria-hidden": ariaHidden = true,
}: AppIconProps) {
	return (
		<HugeiconsIcon icon={icon} size={size} strokeWidth={strokeWidth} className={className} aria-hidden={ariaHidden} />
	);
}

export function fileIconForName(filename: string): IconSvgElement {
	const ext = filename.split(".").pop()?.toLowerCase() ?? "";
	if (ext === "md" || ext === "markdown" || ext === "txt") return File02Icon;
	if (ext === "pdf") return Pdf01Icon;
	if (ext === "doc" || ext === "docx") return Doc01Icon;
	if (ext === "xls" || ext === "xlsx") return Xls01Icon;
	if (ext === "csv" || ext === "tsv") return Csv01Icon;
	if (ext === "ppt" || ext === "pptx") return Ppt01Icon;
	if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "gif" || ext === "svg") {
		return Image01Icon;
	}
	if (
		ext === "ts" ||
		ext === "tsx" ||
		ext === "js" ||
		ext === "jsx" ||
		ext === "mjs" ||
		ext === "json" ||
		ext === "py" ||
		ext === "go" ||
		ext === "rs" ||
		ext === "css" ||
		ext === "html" ||
		ext === "mmd" ||
		ext === "mermaid"
	) {
		return DocumentCodeIcon;
	}
	if (ext === "sh" || ext === "bash" || ext === "zsh" || ext === "ps1") return FileScriptIcon;
	return File01Icon;
}
