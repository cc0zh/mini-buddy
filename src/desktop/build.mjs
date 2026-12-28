import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");
const outDir = path.join(rootDir, "dist/desktop");

async function run() {
	// Main process (self-contained ESM JS bundling pure-JS runtime deps so packaged app.asar needs zero pnpm symlinks).
	await esbuild({
		entryPoints: [path.join(__dirname, "main/index.ts")],
		outfile: path.join(outDir, "main.mjs"),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		sourcemap: true,
		banner: {
			js: 'import { createRequire as __mbCreateRequire } from "node:module"; const require = __mbCreateRequire(import.meta.url);',
		},
		external: ["electron", "node:*"],
	});

	// Preload (CJS — required by Electron sandboxed preload).
	await esbuild({
		entryPoints: [path.join(__dirname, "preload/index.ts")],
		outfile: path.join(outDir, "preload.cjs"),
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "node22",
		sourcemap: true,
		external: ["electron"],
	});

	// Renderer (React 19 + Vite static assets, base "./" for file:// loading).
	await viteBuild({
		root: path.join(__dirname, "renderer"),
		base: "./",
		plugins: [react()],
		build: {
			outDir: path.join(outDir, "renderer"),
			emptyOutDir: true,
			target: "es2024",
		},
	});

	// Copy bundled read-only resources (built-in skills + built-in stdio MCP servers + notices + icon) next to main.mjs.
	const srcResources = path.join(rootDir, "resources");
	const dstResources = path.join(outDir, "resources");
	if (fs.existsSync(srcResources)) {
		fs.rmSync(dstResources, { recursive: true, force: true });
		fs.cpSync(srcResources, dstResources, { recursive: true });
	}
	const iconPng = path.join(rootDir, "build", "icon.png");
	if (fs.existsSync(iconPng)) {
		fs.mkdirSync(dstResources, { recursive: true });
		fs.copyFileSync(iconPng, path.join(dstResources, "icon.png"));
	}
}

run().catch((error) => {
	console.error("[desktop:build] failed:", error);
	process.exitCode = 1;
});
