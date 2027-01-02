import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");
const outDir = path.join(rootDir, "dist/desktop");
const requireFromBuild = createRequire(import.meta.url);

async function run() {
	// Main process (minified ESM JS; heavy optional parsers externalized to node_modules).
	await esbuild({
		entryPoints: [path.join(__dirname, "main/index.ts")],
		outfile: path.join(outDir, "main.mjs"),
		bundle: true,
		minify: true,
		platform: "node",
		format: "esm",
		target: "node22",
		sourcemap: true,
		banner: {
			js: 'import { createRequire as __mbCreateRequire } from "node:module"; const require = __mbCreateRequire(import.meta.url);',
		},
		external: ["electron", "node:*", "playwright-core", "unpdf", "linkedom", "@mixmark-io/domino"],
	});

	// Preload (CJS — required by Electron sandboxed preload).
	await esbuild({
		entryPoints: [path.join(__dirname, "preload/index.ts")],
		outfile: path.join(outDir, "preload.cjs"),
		bundle: true,
		minify: true,
		platform: "node",
		format: "cjs",
		target: "node22",
		sourcemap: true,
		external: ["electron"],
	});

	// Renderer (React 19 + Vite + Tailwind CSS v4 static assets, base "./" for file:// loading).
	const rendererRoot = path.join(__dirname, "renderer");
	await viteBuild({
		root: rendererRoot,
		base: "./",
		plugins: [tailwindcss(), react()],
		resolve: {
			alias: {
				"@": rendererRoot,
			},
		},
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
	// Copy Apache-2.0 pdfjs-dist binary CMaps (+ LICENSE) so non-embedded CJK CID PDFs work offline inside packaged apps.
	const srcCmaps = path.join(path.dirname(requireFromBuild.resolve("pdfjs-dist/package.json")), "cmaps");
	if (fs.existsSync(srcCmaps) && fs.statSync(srcCmaps).isDirectory()) {
		const dstCmaps = path.join(dstResources, "pdf-cmaps");
		fs.mkdirSync(dstCmaps, { recursive: true });
		fs.cpSync(srcCmaps, dstCmaps, { recursive: true });
	}
	// Bundle standalone QuickJS WASM worker + wasm asset into dist/desktop/resources/ptc/ so packaged apps
	// run `run_code` cleanly from extraResources with zero app.asar or node_modules dependency.
	const ptcOutDir = path.join(dstResources, "ptc");
	fs.mkdirSync(ptcOutDir, { recursive: true });
	await esbuild({
		entryPoints: [path.join(rootDir, "src/tools/run-code/worker.ts")],
		outfile: path.join(ptcOutDir, "quickjs-worker.mjs"),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		sourcemap: false,
		banner: {
			js: 'import { createRequire as __mbPtcRequire } from "node:module"; const require = __mbPtcRequire(import.meta.url);',
		},
		external: ["node:*"],
	});
	const wasmCandidates = [
		path.join(rootDir, "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm"),
	];
	const pnpmDir = path.join(rootDir, "node_modules/.pnpm");
	if (fs.existsSync(pnpmDir)) {
		for (const entry of fs.readdirSync(pnpmDir)) {
			if (entry.startsWith("@jitl+quickjs-wasmfile-release-sync@")) {
				wasmCandidates.push(
					path.join(pnpmDir, entry, "node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm"),
				);
			}
		}
	}
	const wasmSrc = wasmCandidates.find((p) => fs.existsSync(p));
	if (!wasmSrc) {
		throw new Error("Could not locate @jitl/quickjs-wasmfile-release-sync emscripten-module.wasm for packaging.");
	}
	fs.copyFileSync(wasmSrc, path.join(ptcOutDir, "emscripten-module.wasm"));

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
