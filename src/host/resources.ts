import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

/**
 * Resolve bundled read-only resources (`skills/`, `mcp-servers/`) independently of `process.cwd()`.
 * Works across:
 *   - source / vitest runs (`src/host/resources.ts` -> `../../resources`)
 *   - bundled Electron dev builds (`dist/desktop/main.mjs` -> `./resources`)
 *   - future packaged Electron installs (`process.resourcesPath/mini-buddy`)
 */
export function resolveBundledResourcesRoot(): string {
	const packagedRoot =
		typeof (process as { resourcesPath?: unknown }).resourcesPath === "string"
			? path.join((process as { resourcesPath: string }).resourcesPath, "mini-buddy")
			: undefined;

	const candidates = [
		...(packagedRoot ? [packagedRoot] : []),
		path.join(THIS_DIR, "resources"),
		path.resolve(THIS_DIR, "..", "..", "resources"),
	];

	for (const candidate of candidates) {
		if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
			return candidate;
		}
	}
	return path.resolve(THIS_DIR, "..", "..", "resources");
}

export function resolveBuiltinSkillsDir(): string | undefined {
	const dir = path.join(resolveBundledResourcesRoot(), "skills");
	return fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : undefined;
}

/**
 * Resolve bundled Apache-2.0 binary CMap directory for offline CJK Type0/CID PDF extraction.
 * Works independently of `process.cwd()` across packaged Electron installs, bundled dev builds,
 * and source/vitest runs (falling back to `node_modules/pdfjs-dist/cmaps`).
 */
export function resolveBuiltinPdfCmapsDir(): string | undefined {
	const candidates = [path.join(resolveBundledResourcesRoot(), "pdf-cmaps")];
	try {
		const pdfjsPkg = requireFromHere.resolve("pdfjs-dist/package.json");
		candidates.push(path.join(path.dirname(pdfjsPkg), "cmaps"));
	} catch {
		candidates.push(path.resolve(THIS_DIR, "..", "..", "node_modules", "pdfjs-dist", "cmaps"));
	}
	for (const candidate of candidates) {
		try {
			if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
				return candidate;
			}
		} catch {
			// continue checking next candidate
		}
	}
	return undefined;
}

export function resolveBuiltinMcpServerScript(filename: string): string | undefined {
	if (!/^[a-zA-Z0-9._-]+\.(?:mjs|js|cjs)$/.test(filename)) return undefined;
	const file = path.join(resolveBundledResourcesRoot(), "mcp-servers", filename);
	return fs.existsSync(file) && fs.statSync(file).isFile() ? file : undefined;
}

/**
 * Resolve the JS runtime command + minimal env for launching built-in Node stdio MCP scripts.
 * Inside Electron (dev or packaged with NO global Node/pnpm), uses Electron's bundled Node runtime.
 */
export function resolveBuiltinNodeRuntime(): { command: string; env: Record<string, string> } {
	const isElectron = Boolean(process.versions.electron);
	return {
		command: process.execPath,
		env: isElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
	};
}
