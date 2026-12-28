/**
 * Audits actual installed runtime dependency license/NOTICE files on disk and writes
 * `resources/THIRD_PARTY_NOTICES.txt` honestly reflecting what each package ships.
 */
import fs from "node:fs";
import path from "node:path";

const rootDir = path.resolve(".");
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const runtimeDeps = Object.keys(pkg.dependencies ?? {});
const extraTransitive = ["cross-spawn", "path-key", "shebang-command", "shebang-regex", "which", "isexe"];

function findPkgDir(name) {
	const direct = path.join(rootDir, "node_modules", name);
	if (fs.existsSync(path.join(direct, "package.json"))) return direct;
	const pnpmDir = path.join(rootDir, "node_modules", ".pnpm");
	if (fs.existsSync(pnpmDir)) {
		const prefix = `${name.replace("/", "+")}@`;
		for (const entry of fs.readdirSync(pnpmDir)) {
			if (entry.startsWith(prefix)) {
				const candidate = path.join(pnpmDir, entry, "node_modules", name);
				if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
			}
		}
	}
	return null;
}

const sections = [
	"mini-buddy Third-Party Software Notices",
	"======================================",
	"",
	"This file is generated from actual files present in node_modules at build time.",
	"Electron itself ships its own LICENSE and LICENSES.chromium.html alongside the executable.",
	"",
];

const seen = new Set();
for (const name of [...runtimeDeps, ...extraTransitive]) {
	if (seen.has(name)) continue;
	seen.add(name);
	const dir = findPkgDir(name);
	if (!dir) continue;
	const meta = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
	sections.push(`## ${meta.name}@${meta.version}`);
	sections.push(`License (package.json): ${meta.license ?? "UNSPECIFIED"}`);
	if (meta.author) {
		sections.push(`Author: ${typeof meta.author === "string" ? meta.author : meta.author.name ?? ""}`);
	}

	const licenseFiles = fs
		.readdirSync(dir)
		.filter((f) => /^(LICENSE|LICENCE|NOTICE)/i.test(f) && fs.statSync(path.join(dir, f)).isFile());
	if (licenseFiles.length > 0) {
		for (const lf of licenseFiles) {
			sections.push(`--- ${lf} ---`);
			sections.push(fs.readFileSync(path.join(dir, lf), "utf8").trim());
		}
	} else {
		sections.push("(No standalone root LICENSE file included in the published npm tarball.)");
	}

	const noticesDir = path.join(dir, "THIRD_PARTY_NOTICES");
	if (fs.existsSync(noticesDir) && fs.statSync(noticesDir).isDirectory()) {
		for (const nf of fs.readdirSync(noticesDir)) {
			const fp = path.join(noticesDir, nf);
			if (!fs.statSync(fp).isFile()) continue;
			sections.push(`--- THIRD_PARTY_NOTICES/${nf} ---`);
			sections.push(fs.readFileSync(fp, "utf8").trim());
		}
	}
	sections.push("");
}

// Also include vendored upstream notices carried inside src/
for (const vendored of ["src/engine/pi/LICENSE", "src/tools/apply-patch/LICENSE"]) {
	const vp = path.join(rootDir, vendored);
	if (fs.existsSync(vp)) {
		sections.push(`## Vendored: ${vendored}`);
		sections.push(fs.readFileSync(vp, "utf8").trim());
		sections.push("");
	}
}

const outPath = path.join(rootDir, "resources", "THIRD_PARTY_NOTICES.txt");
fs.writeFileSync(outPath, `${sections.join("\n")}\n`, "utf8");
console.log(`Wrote ${outPath} (${fs.statSync(outPath).size} bytes)`);
