import type { ReactNode } from "react";

export type SyntaxTokenKind = "plain" | "keyword" | "string" | "comment" | "number" | "type" | "fn";

export interface SyntaxToken {
	kind: SyntaxTokenKind;
	text: string;
}

const EXT_TO_LANG: Record<string, string> = {
	ts: "ts",
	tsx: "tsx",
	mts: "ts",
	cts: "ts",
	js: "js",
	jsx: "jsx",
	mjs: "js",
	cjs: "js",
	json: "json",
	jsonc: "json",
	py: "python",
	pyw: "python",
	go: "go",
	rs: "rust",
	css: "css",
	scss: "css",
	less: "css",
	html: "html",
	htm: "html",
	xml: "html",
	svg: "html",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	sql: "sql",
	md: "markdown",
	mdx: "markdown",
	yaml: "yaml",
	yml: "yaml",
};

const KEYWORDS_BY_FAMILY: Record<string, Set<string>> = {
	js: new Set([
		"async",
		"await",
		"break",
		"case",
		"catch",
		"class",
		"const",
		"continue",
		"debugger",
		"default",
		"delete",
		"do",
		"else",
		"enum",
		"export",
		"extends",
		"false",
		"finally",
		"for",
		"from",
		"function",
		"if",
		"implements",
		"import",
		"in",
		"instanceof",
		"interface",
		"let",
		"new",
		"null",
		"of",
		"private",
		"protected",
		"public",
		"readonly",
		"return",
		"static",
		"super",
		"switch",
		"this",
		"throw",
		"true",
		"try",
		"type",
		"typeof",
		"undefined",
		"var",
		"void",
		"while",
		"yield",
		"as",
		"is",
		"keyof",
		"satisfies",
	]),
	python: new Set([
		"and",
		"as",
		"assert",
		"async",
		"await",
		"break",
		"class",
		"continue",
		"def",
		"del",
		"elif",
		"else",
		"except",
		"False",
		"finally",
		"for",
		"from",
		"global",
		"if",
		"import",
		"in",
		"is",
		"lambda",
		"None",
		"nonlocal",
		"not",
		"or",
		"pass",
		"raise",
		"return",
		"True",
		"try",
		"while",
		"with",
		"yield",
		"match",
		"case",
	]),
	go: new Set([
		"break",
		"case",
		"chan",
		"const",
		"continue",
		"default",
		"defer",
		"else",
		"fallthrough",
		"false",
		"for",
		"func",
		"go",
		"goto",
		"if",
		"import",
		"interface",
		"map",
		"nil",
		"package",
		"range",
		"return",
		"select",
		"struct",
		"switch",
		"true",
		"type",
		"var",
	]),
	rust: new Set([
		"as",
		"async",
		"await",
		"break",
		"const",
		"continue",
		"crate",
		"dyn",
		"else",
		"enum",
		"extern",
		"false",
		"fn",
		"for",
		"if",
		"impl",
		"in",
		"let",
		"loop",
		"match",
		"mod",
		"move",
		"mut",
		"pub",
		"ref",
		"return",
		"self",
		"Self",
		"static",
		"struct",
		"super",
		"trait",
		"true",
		"type",
		"unsafe",
		"use",
		"where",
		"while",
	]),
	bash: new Set([
		"if",
		"then",
		"else",
		"elif",
		"fi",
		"for",
		"do",
		"done",
		"while",
		"until",
		"case",
		"esac",
		"in",
		"function",
		"return",
		"local",
		"export",
		"unset",
		"readonly",
		"true",
		"false",
	]),
	sql: new Set([
		"SELECT",
		"FROM",
		"WHERE",
		"INSERT",
		"INTO",
		"VALUES",
		"UPDATE",
		"SET",
		"DELETE",
		"CREATE",
		"TABLE",
		"INDEX",
		"DROP",
		"ALTER",
		"JOIN",
		"LEFT",
		"RIGHT",
		"INNER",
		"OUTER",
		"ON",
		"AS",
		"AND",
		"OR",
		"NOT",
		"NULL",
		"ORDER",
		"BY",
		"GROUP",
		"HAVING",
		"LIMIT",
		"OFFSET",
		"BEGIN",
		"COMMIT",
		"ROLLBACK",
		"PRIMARY",
		"KEY",
		"UNIQUE",
		"DEFAULT",
		"select",
		"from",
		"where",
		"insert",
		"into",
		"values",
		"update",
		"set",
		"delete",
		"create",
		"table",
		"join",
		"on",
		"as",
		"and",
		"or",
		"not",
		"null",
		"order",
		"by",
		"group",
		"limit",
	]),
	json: new Set(["true", "false", "null"]),
};

const FAMILY_ALIASES: Record<string, string> = {
	ts: "js",
	tsx: "js",
	typescript: "js",
	js: "js",
	jsx: "js",
	javascript: "js",
	mjs: "js",
	cjs: "js",
	py: "python",
	python: "python",
	go: "go",
	golang: "go",
	rs: "rust",
	rust: "rust",
	sh: "bash",
	bash: "bash",
	shell: "bash",
	zsh: "bash",
	sql: "sql",
	sqlite: "sql",
	json: "json",
	jsonc: "json",
	css: "css",
	scss: "css",
	html: "html",
	xml: "html",
	yaml: "yaml",
	yml: "yaml",
	md: "markdown",
	markdown: "markdown",
};

export function inferLangFromPath(filePath?: string): string {
	if (!filePath) return "";
	const base = filePath.replace(/\\/g, "/").split("/").pop() ?? "";
	const dot = base.lastIndexOf(".");
	if (dot < 0) return "";
	const ext = base.slice(dot + 1).toLowerCase();
	return EXT_TO_LANG[ext] ?? "";
}

const TOKEN_STYLE: Record<SyntaxTokenKind, string | undefined> = {
	plain: undefined,
	keyword: "text-[var(--syn-keyword)] font-medium",
	string: "text-[var(--syn-string)]",
	comment: "text-[var(--syn-comment)] italic",
	number: "text-[var(--syn-number)]",
	type: "text-[var(--syn-type)]",
	fn: "text-[var(--syn-fn)]",
};

// Single-line regex tokenizers (fast, zero-dep, safe on arbitrary lines)
// C-style languages support `//` and `/* ... */` comments; non-C-style languages (Python, YAML, Bash, SQL, HTML)
// must NOT treat `//` (e.g. Python floor division `a // b` or YAML/Bash URLs `https://...`) as comments.
const C_STYLE_LINE_TOKEN_RE =
	/(\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;
const NON_C_STYLE_LINE_TOKEN_RE =
	/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;

const C_STYLE_COMMENT_FAMILIES = new Set(["js", "go", "rust", "css", "json"]);
const HASH_COMMENT_FAMILIES = new Set(["python", "bash", "yaml"]);
const DASH_COMMENT_FAMILIES = new Set(["sql"]);

export function tokenizeCodeLine(line: string, lang?: string): SyntaxToken[] {
	if (!line) return [];
	const family = FAMILY_ALIASES[(lang ?? "").trim().toLowerCase()] ?? "";
	if (!family || family === "markdown") {
		return [{ kind: "plain", text: line }];
	}

	const keywords = KEYWORDS_BY_FAMILY[family];
	const tokens: SyntaxToken[] = [];

	// Handle hash or -- comments up front so strings before them still tokenize cleanly
	let codePart = line;
	let trailingComment = "";
	if (HASH_COMMENT_FAMILIES.has(family) || DASH_COMMENT_FAMILIES.has(family)) {
		const marker = HASH_COMMENT_FAMILIES.has(family) ? "#" : "--";
		let inQuote: string | null = null;
		for (let i = 0; i < line.length; i++) {
			const ch = line[i];
			if (inQuote) {
				if (ch === "\\" && i + 1 < line.length) {
					i++;
					continue;
				}
				if (ch === inQuote) inQuote = null;
				continue;
			}
			if (ch === '"' || ch === "'" || ch === "`") {
				inQuote = ch;
				continue;
			}
			if (line.startsWith(marker, i)) {
				codePart = line.slice(0, i);
				trailingComment = line.slice(i);
				break;
			}
		}
	}

	const isCStyle = C_STYLE_COMMENT_FAMILIES.has(family);
	const tokenRe = isCStyle ? C_STYLE_LINE_TOKEN_RE : NON_C_STYLE_LINE_TOKEN_RE;
	tokenRe.lastIndex = 0;
	let cursor = 0;
	let match: RegExpExecArray | null = tokenRe.exec(codePart);
	while (match !== null) {
		const start = match.index;
		const text = match[0];
		if (start > cursor) {
			tokens.push({ kind: "plain", text: codePart.slice(cursor, start) });
		}

		let kind: SyntaxTokenKind = "plain";
		const first = text[0];
		if (isCStyle && (text.startsWith("//") || text.startsWith("/*"))) {
			kind = "comment";
		} else if (first === '"' || first === "'" || first === "`") {
			// In JSON, keys followed by ':' get type-tinted for readability
			const rest = codePart.slice(start + text.length).trimStart();
			kind = family === "json" && rest.startsWith(":") ? "type" : "string";
		} else if (first >= "0" && first <= "9") {
			kind = "number";
		} else if (keywords?.has(text)) {
			kind = "keyword";
		} else if (family === "css" && codePart[start - 1] === "-") {
			kind = "plain";
		} else if (codePart[start + text.length] === "(" && first !== first.toUpperCase()) {
			kind = "fn";
		} else if (
			(family === "js" || family === "go" || family === "rust" || family === "python") &&
			/^[A-Z][A-Za-z0-9_]*$/.test(text) &&
			text.length > 1
		) {
			kind = "type";
		}

		tokens.push({ kind, text });
		cursor = start + text.length;
		match = tokenRe.exec(codePart);
	}

	if (cursor < codePart.length) {
		tokens.push({ kind: "plain", text: codePart.slice(cursor) });
	}
	if (trailingComment) {
		tokens.push({ kind: "comment", text: trailingComment });
	}

	return tokens;
}

export function renderHighlightedLine(line: string, lang?: string): ReactNode {
	if (!line) return " ";
	const tokens = tokenizeCodeLine(line, lang);
	if (tokens.length === 1 && tokens[0].kind === "plain") {
		return line;
	}
	return tokens.map((tok, i) => {
		const cls = TOKEN_STYLE[tok.kind];
		if (!cls) return tok.text;
		return (
			<span key={`${i}-${tok.kind}`} className={cls} data-syn={tok.kind}>
				{tok.text}
			</span>
		);
	});
}
