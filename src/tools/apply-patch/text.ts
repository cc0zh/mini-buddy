/**
 * Adapted from J3n5en/EnsoCode v0.3.11 (commit 7fecd2e942c55f30dc7752cf317721afc8b7cde3)
 * MIT License — Copyright (c) 2026 EnsoAI Team. See ./LICENSE and ./UPSTREAM.md.
 *
 * Local adaptations:
 * - Reject ambiguous multi-matches in seekSequence() instead of picking the first occurrence.
 * - Preserve exact original presence/absence of trailing newline (unless appending past EOF).
 * - Return ApplyUpdateMetadata alongside the patched Buffer.
 */

import { isUtf8 } from "node:buffer";
import { closestMatchHint } from "./closest-match.ts";
import type { ApplyPatchChunk } from "./types.ts";

interface SourceLine {
	text: string;
	ending?: string;
}

export interface MatchBudget {
	remaining: number;
}

export interface ApplyUpdateMetadata {
	bomPreserved: boolean;
	lineEnding: "\n" | "\r\n" | "\r";
	hadTrailingNewline: boolean;
	hasTrailingNewline: boolean;
	trailingNewlinePreserved: boolean;
}

export interface AppliedReplacementSpan {
	index: number;
	count: number;
	newCount: number;
}

export interface ApplyUpdateResult {
	buffer: Buffer;
	meta: ApplyUpdateMetadata;
	replacements: AppliedReplacementSpan[];
}

interface Replacement {
	index: number;
	count: number;
	lines: string[];
	order: number;
}

function decode(raw: Buffer, path: string): string {
	if (!isUtf8(raw)) throw new Error(`File is not valid UTF-8: ${path}`);
	const value = raw.toString("utf8");
	if (value.includes("\0")) throw new Error(`Binary file cannot be patched: ${path}`);
	return value;
}

function parseSource(
	raw: Buffer,
	path: string,
): {
	bom: string;
	lines: SourceLine[];
	preferredEnding: "\n" | "\r\n" | "\r";
	hadTrailingNewline: boolean;
	text: string;
} {
	const text = decode(raw, path);
	const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
	const body = bom ? text.slice(1) : text;
	const lines: SourceLine[] = [];
	let preferredEnding: "\n" | "\r\n" | "\r" = "\n";
	let sawEnding = false;
	let start = 0;
	for (let cursor = 0; cursor < body.length; cursor += 1) {
		let ending: "\n" | "\r\n" | "\r" | undefined;
		if (body[cursor] === "\r") {
			ending = body[cursor + 1] === "\n" ? "\r\n" : "\r";
		} else if (body[cursor] === "\n") {
			ending = "\n";
		}
		if (!ending) continue;
		if (!sawEnding) {
			preferredEnding = ending;
			sawEnding = true;
		}
		lines.push({ text: body.slice(start, cursor), ending });
		cursor += ending.length - 1;
		start = cursor + 1;
	}
	if (start < body.length) lines.push({ text: body.slice(start) });
	const hadTrailingNewline = lines.length > 0 && lines.at(-1)?.ending !== undefined;
	return { bom, lines, preferredEnding, hadTrailingNewline, text };
}

function normalizePunctuation(value: string): string {
	return [...value.trim()]
		.map((char) => {
			switch (char) {
				case "\u2010":
				case "\u2011":
				case "\u2012":
				case "\u2013":
				case "\u2014":
				case "\u2015":
				case "\u2212":
					return "-";
				case "\u2018":
				case "\u2019":
				case "\u201A":
				case "\u201B":
					return "'";
				case "\u201C":
				case "\u201D":
				case "\u201E":
				case "\u201F":
					return '"';
				case "\u00A0":
				case "\u2002":
				case "\u2003":
				case "\u2004":
				case "\u2005":
				case "\u2006":
				case "\u2007":
				case "\u2008":
				case "\u2009":
				case "\u200A":
				case "\u202F":
				case "\u205F":
				case "\u3000":
					return " ";
				default:
					return char;
			}
		})
		.join("");
}

export class AmbiguousPatchMatchError extends Error {
	readonly matchLines: number[];
	constructor(message: string, matchLines: number[]) {
		super(message);
		this.name = "AmbiguousPatchMatchError";
		this.matchLines = matchLines;
	}
}

function seekSequence(
	lines: readonly string[],
	pattern: readonly string[],
	start: number,
	eof: boolean,
	budget: MatchBudget,
	path: string,
	label = "expected lines",
): number | undefined {
	if (pattern.length === 0) return start;
	if (pattern.length > lines.length) return undefined;
	const last = lines.length - pattern.length;
	const searchStart = eof ? Math.max(start, last) : start;
	const matchAt = (index: number, equal: (left: string, right: string) => boolean): boolean => {
		budget.remaining -= pattern.length;
		if (budget.remaining < 0) throw new Error("apply_patch comparison limit exceeded");
		return pattern.every((line, offset) => equal(lines[index + offset], line));
	};
	const findUnique = (equal: (left: string, right: string) => boolean): number | undefined => {
		const matches: number[] = [];
		for (let index = searchStart; index <= last; index += 1) {
			if (matchAt(index, equal)) {
				matches.push(index);
				if (matches.length >= 6) break;
			}
		}
		if (matches.length > 1) {
			const lineNums = matches.map((i) => i + 1);
			const suffix = matches.length >= 6 ? "+" : "";
			throw new AmbiguousPatchMatchError(
				`Ambiguous patch match for ${label} in ${path}: matched ${matches.length}${suffix} locations (lines ${lineNums.join(", ")}). Provide more surrounding context.`,
				lineNums,
			);
		}
		return matches[0];
	};
	return (
		findUnique((left, right) => left === right) ??
		findUnique((left, right) => left.trimEnd() === right.trimEnd()) ??
		findUnique((left, right) => left.trim() === right.trim()) ??
		findUnique((left, right) => normalizePunctuation(left) === normalizePunctuation(right))
	);
}

function computeReplacements(
	sourceLines: readonly SourceLine[],
	chunks: readonly ApplyPatchChunk[],
	path: string,
	budget: MatchBudget,
): Replacement[] {
	const lines = sourceLines.map((line) => line.text);
	const replacements: Replacement[] = [];
	let lineIndex = 0;
	let order = 0;
	for (const chunk of chunks) {
		if (chunk.restartSearch) lineIndex = 0;
		if (chunk.changeContext !== undefined) {
			const found = seekSequence(
				lines,
				[chunk.changeContext],
				lineIndex,
				false,
				budget,
				path,
				`context '${chunk.changeContext}'`,
			);
			if (found === undefined) {
				throw new Error(`Failed to find context '${chunk.changeContext}' in ${path}`);
			}
			lineIndex = found + 1;
		}
		if (chunk.oldLines.length === 0) {
			replacements.push({ index: lines.length, count: 0, lines: chunk.newLines, order: order++ });
			continue;
		}
		let pattern: readonly string[] = chunk.oldLines;
		let nextLines: readonly string[] = chunk.newLines;
		let found = seekSequence(lines, pattern, lineIndex, chunk.endOfFile, budget, path);
		if (found === undefined && pattern.at(-1) === "") {
			pattern = pattern.slice(0, -1);
			if (nextLines.at(-1) === "") nextLines = nextLines.slice(0, -1);
			found = seekSequence(lines, pattern, lineIndex, chunk.endOfFile, budget, path);
		}
		if (found === undefined) {
			const earlier =
				lineIndex > 0
					? seekSequence(lines, pattern, 0, false, { remaining: Number.MAX_SAFE_INTEGER }, path)
					: undefined;
			const hint =
				earlier !== undefined
					? `These lines exist at line ${earlier + 1}, above the previous hunk. Order hunks top to bottom.`
					: closestMatchHint(lines, chunk.oldLines);
			throw new Error(
				`Failed to find expected lines in ${path}:\n${chunk.oldLines.join("\n")}${hint ? `\n\n${hint}` : ""}`,
			);
		}
		let oldStart = 0;
		let newStart = 0;
		for (const [oldContext, newContext] of chunk.contextLineIndices) {
			if (oldContext >= pattern.length || newContext >= nextLines.length) break;
			if (oldStart !== oldContext || newStart !== newContext) {
				replacements.push({
					index: found + oldStart,
					count: oldContext - oldStart,
					lines: nextLines.slice(newStart, newContext).slice(),
					order: order++,
				});
			}
			oldStart = oldContext + 1;
			newStart = newContext + 1;
		}
		if (oldStart !== pattern.length || newStart !== nextLines.length) {
			replacements.push({
				index: found + oldStart,
				count: pattern.length - oldStart,
				lines: nextLines.slice(newStart).slice(),
				order: order++,
			});
		}
		lineIndex = found + pattern.length;
	}
	return replacements.sort((left, right) => left.index - right.index || left.order - right.order);
}

export function applyUpdateChunks(
	raw: Buffer,
	path: string,
	chunks: readonly ApplyPatchChunk[],
	budget: MatchBudget = { remaining: Number.MAX_SAFE_INTEGER },
): ApplyUpdateResult {
	const source = parseSource(raw, path);
	if (chunks.length === 0) {
		return {
			buffer: Buffer.from(source.text, "utf8"),
			meta: {
				bomPreserved: source.bom.length > 0,
				lineEnding: source.preferredEnding,
				hadTrailingNewline: source.hadTrailingNewline,
				hasTrailingNewline: source.hadTrailingNewline,
				trailingNewlinePreserved: true,
			},
			replacements: [],
		};
	}
	const replacements = computeReplacements(source.lines, chunks, path, budget);
	const result: SourceLine[] = [];
	let sourceIndex = 0;
	for (const replacement of replacements) {
		if (replacement.index < sourceIndex) throw new Error(`Overlapping update chunks in ${path}`);
		for (let index = sourceIndex; index < replacement.index; index += 1) {
			result.push(source.lines[index]);
		}
		for (const text of replacement.lines) {
			result.push({ text, ending: source.preferredEnding });
		}
		sourceIndex = replacement.index + replacement.count;
	}
	for (let index = sourceIndex; index < source.lines.length; index += 1) {
		result.push(source.lines[index]);
	}

	// Determine whether an explicit EOF chunk changed the trailing newline state.
	// When no EOF chunk explicitly adds/removes a trailing newline, preserve original semantics.
	let wantTrailingNewline = source.hadTrailingNewline;
	const lastChunk = chunks.at(-1);
	if (lastChunk?.endOfFile) {
		const oldEndedEmpty = lastChunk.oldLines.at(-1) === "";
		const newEndedEmpty = lastChunk.newLines.at(-1) === "";
		if (!source.hadTrailingNewline && !oldEndedEmpty && newEndedEmpty && result.at(-1)?.text === "") {
			result.pop();
			wantTrailingNewline = true;
		} else if (source.hadTrailingNewline && oldEndedEmpty && !newEndedEmpty) {
			wantTrailingNewline = false;
		}
	}

	for (let i = 0; i < result.length; i += 1) {
		if (i < result.length - 1) {
			result[i].ending ??= source.preferredEnding;
		} else {
			result[i].ending = wantTrailingNewline ? (result[i].ending ?? source.preferredEnding) : undefined;
		}
	}
	const hasTrailingNewline = result.length > 0 && result.at(-1)?.ending !== undefined;
	const body = result.map((line) => `${line.text}${line.ending ?? ""}`).join("");
	return {
		buffer: Buffer.from(source.bom + body, "utf8"),
		meta: {
			bomPreserved: source.bom.length > 0,
			lineEnding: source.preferredEnding,
			hadTrailingNewline: source.hadTrailingNewline,
			hasTrailingNewline,
			trailingNewlinePreserved: hasTrailingNewline === source.hadTrailingNewline,
		},
		replacements: replacements.map((r) => ({ index: r.index, count: r.count, newCount: r.lines.length })),
	};
}

export function decodePatchText(raw: Buffer, path: string): string {
	return decode(raw, path);
}
