/**
 * Minimal, strict, zero-dependency YAML 1.2 subset parser and serializer for eval task files.
 * Supports: mappings, block/flow sequences, flow mappings, single/double quoted strings,
 * block scalars (|, |-, >, >-), booleans, numbers, null, comments, and CRLF line endings.
 * Rejects tabs for indentation, duplicate mapping keys, and malformed structures with line numbers.
 */

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface Line {
	num: number;
	indent: number;
	raw: string;
	text: string;
}

class YamlParseError extends Error {
	constructor(message: string, lineNum?: number) {
		super(lineNum !== undefined ? `YAML parse error at line ${lineNum}: ${message}` : `YAML parse error: ${message}`);
		this.name = "YamlParseError";
	}
}

function stripInlineComment(raw: string): string {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (inDouble) {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inDouble = false;
			}
			continue;
		}
		if (inSingle) {
			if (ch === "'") {
				if (raw[i + 1] === "'") {
					i++;
				} else {
					inSingle = false;
				}
			}
			continue;
		}
		if (ch === '"') {
			inDouble = true;
		} else if (ch === "'") {
			inSingle = true;
		} else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
			return raw.slice(0, i).trimEnd();
		}
	}
	return raw.trimEnd();
}

function tokenizeLines(source: string): Line[] {
	const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const rawLines = normalized.split("\n");
	const lines: Line[] = [];
	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i];
		let indent = 0;
		while (indent < raw.length && raw[indent] === " ") indent++;
		if (indent < raw.length && raw[indent] === "\t") {
			throw new YamlParseError("tabs are not allowed for indentation", i + 1);
		}
		const trimmed = raw.slice(indent);
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		lines.push({ num: i + 1, indent, raw, text: stripInlineComment(trimmed) });
	}
	return lines;
}

function splitKeyValue(text: string, lineNum: number): { key: string; rest: string } | null {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inDouble) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") {
				if (text[i + 1] === "'") i++;
				else inSingle = false;
			}
			continue;
		}
		if (ch === '"') inDouble = true;
		else if (ch === "'") inSingle = true;
		else if (ch === "[" || ch === "{") depth++;
		else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
		else if (ch === ":" && depth === 0 && (i + 1 === text.length || text[i + 1] === " ")) {
			const rawKey = text.slice(0, i).trim();
			if (!rawKey) throw new YamlParseError("empty mapping key", lineNum);
			const key = parseKey(rawKey, lineNum);
			return { key, rest: text.slice(i + 1).trim() };
		}
	}
	return null;
}

function parseKey(raw: string, lineNum: number): string {
	if (raw.startsWith('"') || raw.startsWith("'")) {
		const v = parseQuoted(raw, lineNum);
		return String(v);
	}
	return raw;
}

function parseDoubleQuoted(raw: string, lineNum: number): string {
	if (!raw.endsWith('"') || raw.length < 2) {
		throw new YamlParseError(`unterminated double-quoted string: ${raw}`, lineNum);
	}
	let out = "";
	for (let i = 1; i < raw.length - 1; i++) {
		const ch = raw[i];
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = raw[++i];
		if (next === undefined) throw new YamlParseError("trailing escape in double-quoted string", lineNum);
		switch (next) {
			case "n":
				out += "\n";
				break;
			case "r":
				out += "\r";
				break;
			case "t":
				out += "\t";
				break;
			case '"':
				out += '"';
				break;
			case "\\":
				out += "\\";
				break;
			case "/":
				out += "/";
				break;
			case "0":
				out += "\0";
				break;
			case "u": {
				const hex = raw.slice(i + 1, i + 5);
				if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
					throw new YamlParseError(`invalid \\u escape: \\u${hex}`, lineNum);
				}
				out += String.fromCharCode(Number.parseInt(hex, 16));
				i += 4;
				break;
			}
			default:
				throw new YamlParseError(`unsupported escape sequence: \\${next}`, lineNum);
		}
	}
	return out;
}

function parseSingleQuoted(raw: string, lineNum: number): string {
	if (!raw.endsWith("'") || raw.length < 2) {
		throw new YamlParseError(`unterminated single-quoted string: ${raw}`, lineNum);
	}
	return raw.slice(1, -1).replace(/''/g, "'");
}

function parseQuoted(raw: string, lineNum: number): string {
	return raw.startsWith('"') ? parseDoubleQuoted(raw, lineNum) : parseSingleQuoted(raw, lineNum);
}

function splitFlowItems(inner: string, lineNum: number): string[] {
	const items: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	let depth = 0;
	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (inDouble) {
			current += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			current += ch;
			if (ch === "'") {
				if (inner[i + 1] === "'") {
					current += inner[++i];
				} else {
					inSingle = false;
				}
			}
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			current += ch;
		} else if (ch === "'") {
			inSingle = true;
			current += ch;
		} else if (ch === "[" || ch === "{") {
			depth++;
			current += ch;
		} else if (ch === "]" || ch === "}") {
			depth--;
			if (depth < 0) throw new YamlParseError("unbalanced closing bracket in flow collection", lineNum);
			current += ch;
		} else if (ch === "," && depth === 0) {
			if (current.trim().length > 0) items.push(current.trim());
			current = "";
		} else {
			current += ch;
		}
	}
	if (inSingle || inDouble || depth !== 0) {
		throw new YamlParseError("unterminated flow collection", lineNum);
	}
	if (current.trim().length > 0) items.push(current.trim());
	return items;
}

function parseScalar(raw: string, lineNum: number): YamlValue {
	const s = raw.trim();
	if (s === "" || s === "null" || s === "~") return null;
	if (s === "true") return true;
	if (s === "false") return false;
	if (s.startsWith('"') || s.startsWith("'")) return parseQuoted(s, lineNum);
	if (s.startsWith("[")) {
		if (!s.endsWith("]")) throw new YamlParseError("unterminated flow sequence", lineNum);
		const inner = s.slice(1, -1).trim();
		if (!inner) return [];
		return splitFlowItems(inner, lineNum).map((item) => parseScalar(item, lineNum));
	}
	if (s.startsWith("{")) {
		if (!s.endsWith("}")) throw new YamlParseError("unterminated flow mapping", lineNum);
		const inner = s.slice(1, -1).trim();
		if (!inner) return {};
		const obj: Record<string, YamlValue> = {};
		for (const part of splitFlowItems(inner, lineNum)) {
			const kv = splitKeyValue(part, lineNum);
			if (!kv) throw new YamlParseError(`expected key: value in flow mapping: ${part}`, lineNum);
			if (Object.hasOwn(obj, kv.key)) throw new YamlParseError(`duplicate key "${kv.key}"`, lineNum);
			obj[kv.key] = kv.rest === "" ? null : parseScalar(kv.rest, lineNum);
		}
		return obj;
	}
	if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
		const n = Number(s);
		if (Number.isFinite(n)) return n;
	}
	return s;
}

interface RawLines {
	lines: string[];
}

function parseBlockScalar(
	rawSource: RawLines,
	afterLineNum: number,
	parentIndent: number,
	style: "|" | "|-" | ">" | ">-",
): { value: string; lastConsumedLineNum: number } {
	const collected: string[] = [];
	let blockIndent: number | undefined;
	let i = afterLineNum; // 0-based index of the next raw line (lineNum is 1-based)
	let lastNonEmptyLineNum = afterLineNum;

	while (i < rawSource.lines.length) {
		const raw = rawSource.lines[i];
		const isBlank = raw.trim() === "";
		let indent = 0;
		while (indent < raw.length && raw[indent] === " ") indent++;
		if (indent < raw.length && raw[indent] === "\t" && !isBlank && indent <= (blockIndent ?? parentIndent)) {
			throw new YamlParseError("tabs are not allowed for block scalar indentation", i + 1);
		}
		if (isBlank) {
			collected.push("");
			i++;
			continue;
		}
		if (blockIndent === undefined) {
			if (indent <= parentIndent) break;
			blockIndent = indent;
		}
		if (indent < blockIndent) break;
		collected.push(raw.slice(blockIndent));
		lastNonEmptyLineNum = i + 1;
		i++;
	}

	while (collected.length > 0 && collected[collected.length - 1] === "") {
		collected.pop();
	}

	if (style === "|" || style === "|-") {
		const joined = collected.join("\n");
		return {
			value: style === "|" && collected.length > 0 ? `${joined}\n` : joined,
			lastConsumedLineNum: lastNonEmptyLineNum,
		};
	}

	// Folded scalar (> / >-)
	const foldedLines: string[] = [];
	for (let j = 0; j < collected.length; j++) {
		const curr = collected[j];
		if (curr === "") {
			foldedLines.push("\n");
		} else if (j === 0 || collected[j - 1] === "") {
			foldedLines.push(curr);
		} else {
			foldedLines.push(` ${curr}`);
		}
	}
	const joined = foldedLines.join("");
	return {
		value: style === ">" && collected.length > 0 ? `${joined}\n` : joined,
		lastConsumedLineNum: lastNonEmptyLineNum,
	};
}

function isBlockScalarHeader(rest: string): rest is "|" | "|-" | ">" | ">-" {
	return rest === "|" || rest === "|-" || rest === ">" || rest === ">-";
}

export function parseYaml(source: string): YamlValue {
	const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const rawLines: RawLines = { lines: normalized.split("\n") };
	const tokens = tokenizeLines(source);
	if (tokens.length === 0) return null;

	// Strip optional leading document separator `---`
	let startIdx = 0;
	if (tokens[0].text === "---") startIdx = 1;
	if (startIdx >= tokens.length) return null;

	const parseNode = (idx: number, minIndent: number): { value: YamlValue; nextIdx: number } => {
		const line = tokens[idx];
		if (line.indent < minIndent) {
			throw new YamlParseError("unexpected indentation", line.num);
		}
		if (line.text === "-" || line.text.startsWith("- ")) {
			return parseSequence(idx, line.indent);
		}
		const kv = splitKeyValue(line.text, line.num);
		if (kv) {
			return parseMapping(idx, line.indent);
		}
		if (isBlockScalarHeader(line.text)) {
			const scalar = parseBlockScalar(rawLines, line.num, line.indent, line.text);
			let nextIdx = idx + 1;
			while (nextIdx < tokens.length && tokens[nextIdx].num <= scalar.lastConsumedLineNum) nextIdx++;
			return { value: scalar.value, nextIdx };
		}
		return { value: parseScalar(line.text, line.num), nextIdx: idx + 1 };
	};

	const parseSequence = (start: number, indent: number): { value: YamlValue[]; nextIdx: number } => {
		const items: YamlValue[] = [];
		let idx = start;
		while (idx < tokens.length) {
			const line = tokens[idx];
			if (line.indent < indent) break;
			if (line.indent > indent) {
				throw new YamlParseError(`unexpected indentation in sequence`, line.num);
			}
			if (line.text === "...") return { value: items, nextIdx: idx + 1 };
			if (!(line.text === "-" || line.text.startsWith("- "))) break;
			const afterDash = line.text === "-" ? "" : line.text.slice(2).trimStart();
			if (afterDash === "") {
				if (idx + 1 >= tokens.length || tokens[idx + 1].indent <= indent) {
					items.push(null);
					idx++;
				} else {
					const child = parseNode(idx + 1, indent + 1);
					items.push(child.value);
					idx = child.nextIdx;
				}
				continue;
			}
			if (isBlockScalarHeader(afterDash)) {
				const scalar = parseBlockScalar(rawLines, line.num, indent, afterDash);
				items.push(scalar.value);
				idx++;
				while (idx < tokens.length && tokens[idx].num <= scalar.lastConsumedLineNum) idx++;
				continue;
			}
			const kv = splitKeyValue(afterDash, line.num);
			if (kv) {
				const entryIndent = indent + (line.text.length - afterDash.length);
				const synthetic: Line = { ...line, indent: entryIndent, text: afterDash };
				const saved = tokens[idx];
				tokens[idx] = synthetic;
				const mapped = parseMapping(idx, entryIndent);
				tokens[idx] = saved;
				items.push(mapped.value);
				idx = mapped.nextIdx;
				continue;
			}
			items.push(parseScalar(afterDash, line.num));
			idx++;
		}
		return { value: items, nextIdx: idx };
	};

	const parseMapping = (start: number, indent: number): { value: Record<string, YamlValue>; nextIdx: number } => {
		const map: Record<string, YamlValue> = {};
		let idx = start;
		while (idx < tokens.length) {
			const line = tokens[idx];
			if (line.indent < indent) break;
			if (line.indent > indent) {
				throw new YamlParseError("unexpected indentation in mapping", line.num);
			}
			if (line.text === "...") return { value: map, nextIdx: idx + 1 };
			if (line.text === "-" || line.text.startsWith("- ")) break;
			const kv = splitKeyValue(line.text, line.num);
			if (!kv) {
				throw new YamlParseError(`expected "key: value", got "${line.text}"`, line.num);
			}
			if (Object.hasOwn(map, kv.key)) {
				throw new YamlParseError(`duplicate mapping key "${kv.key}"`, line.num);
			}
			if (kv.rest === "") {
				if (idx + 1 < tokens.length && tokens[idx + 1].indent > indent) {
					const child = parseNode(idx + 1, indent + 1);
					map[kv.key] = child.value;
					idx = child.nextIdx;
				} else if (
					idx + 1 < tokens.length &&
					tokens[idx + 1].indent === indent &&
					(tokens[idx + 1].text === "-" || tokens[idx + 1].text.startsWith("- "))
				) {
					const child = parseSequence(idx + 1, indent);
					map[kv.key] = child.value;
					idx = child.nextIdx;
				} else {
					map[kv.key] = null;
					idx++;
				}
			} else if (isBlockScalarHeader(kv.rest)) {
				const scalar = parseBlockScalar(rawLines, line.num, indent, kv.rest);
				map[kv.key] = scalar.value;
				idx++;
				while (idx < tokens.length && tokens[idx].num <= scalar.lastConsumedLineNum) idx++;
			} else {
				map[kv.key] = parseScalar(kv.rest, line.num);
				idx++;
			}
		}
		return { value: map, nextIdx: idx };
	};

	const result = parseNode(startIdx, tokens[startIdx].indent);
	if (result.nextIdx < tokens.length && tokens[result.nextIdx].text !== "...") {
		throw new YamlParseError(`unexpected trailing content: ${tokens[result.nextIdx].text}`, tokens[result.nextIdx].num);
	}
	return result.value;
}

function formatKey(key: string): string {
	if (/^[a-zA-Z0-9_.-]+$/.test(key) && !["true", "false", "null", "yes", "no"].includes(key)) {
		return key;
	}
	return JSON.stringify(key);
}

function formatScalar(value: string | number | boolean | null): string {
	if (value === null) return "null";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") return String(value);
	if (value === "") return '""';
	if (
		/^[\s]|[\s]$/.test(value) ||
		/[:#\[\]{},&*!|>'"%@`]/.test(value) ||
		["true", "false", "null", "~"].includes(value) ||
		/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)
	) {
		return JSON.stringify(value);
	}
	return value;
}

export function dumpYaml(value: YamlValue, indent = 0): string {
	const pad = "  ".repeat(indent);
	if (value === null || typeof value === "boolean" || typeof value === "number") {
		return `${formatScalar(value)}\n`;
	}
	if (typeof value === "string") {
		if (value.includes("\n")) {
			const hasTrailing = value.endsWith("\n");
			const header = hasTrailing ? "|" : "|-";
			const body = (hasTrailing ? value.slice(0, -1) : value)
				.split("\n")
				.map((line) => (line === "" ? "" : `${pad}  ${line}`))
				.join("\n");
			return `${header}\n${body}\n`;
		}
		return `${formatScalar(value)}\n`;
	}
	if (Array.isArray(value)) {
		if (value.length === 0) return "[]\n";
		const out: string[] = [];
		for (const item of value) {
			if (item === null || typeof item === "boolean" || typeof item === "number") {
				out.push(`${pad}- ${formatScalar(item)}`);
			} else if (typeof item === "string") {
				if (item.includes("\n")) {
					const hasTrailing = item.endsWith("\n");
					const header = hasTrailing ? "|" : "|-";
					const body = (hasTrailing ? item.slice(0, -1) : item)
						.split("\n")
						.map((line) => (line === "" ? "" : `${pad}  ${line}`))
						.join("\n");
					out.push(`${pad}- ${header}\n${body}`);
				} else {
					out.push(`${pad}- ${formatScalar(item)}`);
				}
			} else if (Array.isArray(item)) {
				if (item.length === 0) {
					out.push(`${pad}- []`);
				} else {
					out.push(`${pad}-\n${dumpYaml(item, indent + 1).trimEnd()}`);
				}
			} else {
				const entries = Object.entries(item);
				if (entries.length === 0) {
					out.push(`${pad}- {}`);
				} else {
					const rendered = dumpYaml(item, indent + 1)
						.trimEnd()
						.split("\n");
					const first = rendered[0].trimStart();
					const rest = rendered.slice(1);
					out.push([`${pad}- ${first}`, ...rest].join("\n"));
				}
			}
		}
		return `${out.join("\n")}\n`;
	}
	const entries = Object.entries(value);
	if (entries.length === 0) return "{}\n";
	const out: string[] = [];
	for (const [k, v] of entries) {
		const fk = formatKey(k);
		if (v === null || typeof v === "boolean" || typeof v === "number") {
			out.push(`${pad}${fk}: ${formatScalar(v)}`);
		} else if (typeof v === "string") {
			if (v.includes("\n")) {
				const hasTrailing = v.endsWith("\n");
				const header = hasTrailing ? "|" : "|-";
				const body = (hasTrailing ? v.slice(0, -1) : v)
					.split("\n")
					.map((line) => (line === "" ? "" : `${pad}  ${line}`))
					.join("\n");
				out.push(`${pad}${fk}: ${header}\n${body}`);
			} else {
				out.push(`${pad}${fk}: ${formatScalar(v)}`);
			}
		} else if (Array.isArray(v)) {
			if (v.length === 0) {
				out.push(`${pad}${fk}: []`);
			} else {
				out.push(`${pad}${fk}:\n${dumpYaml(v, indent + 1).trimEnd()}`);
			}
		} else {
			if (Object.keys(v).length === 0) {
				out.push(`${pad}${fk}: {}`);
			} else {
				out.push(`${pad}${fk}:\n${dumpYaml(v, indent + 1).trimEnd()}`);
			}
		}
	}
	return `${out.join("\n")}\n`;
}
