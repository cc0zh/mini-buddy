/**
 * Adapted from J3n5en/EnsoCode v0.3.11 (commit 7fecd2e942c55f30dc7752cf317721afc8b7cde3)
 * MIT License — Copyright (c) 2026 EnsoAI Team. See ./LICENSE and ./UPSTREAM.md.
 */

export interface ApplyPatchChunk {
	changeContext?: string;
	oldLines: string[];
	newLines: string[];
	contextLineIndices: Array<[number, number]>;
	endOfFile: boolean;
	/** 合并进来的同文件后续 Update 段：从文件开头重新查找 */
	restartSearch?: boolean;
}

export type ApplyPatchOperation =
	| { type: "add"; path: string; content: string }
	| { type: "delete"; path: string }
	| { type: "update"; path: string; movePath?: string; chunks: ApplyPatchChunk[] };
