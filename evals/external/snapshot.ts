/**
 * Version-agnostic frozen snapshot materializer.
 *
 * Exports only required product source (`src`, `resources`, `package.json`, `tsconfig.json`)
 * from an immutable Git commit via `git archive` into an isolated temp directory,
 * links the workspace's read-only `node_modules` via a junction/symlink (zero extra
 * persistent git worktrees, never switches or touches the current checkout), and
 * records SHA-256 fingerprints of key product files so provenance proves both
 * versions genuinely loaded different frozen trees rather than the dev checkout.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FROZEN_COMMITS = {
	before: "ea33354b27407874b1f141a936cfdf496fbc39d8",
	after: "92af4d4eb6eff6578ca34f6a27a049ef5b6d2e5e",
} as const;

export type VersionLabel = keyof typeof FROZEN_COMMITS;

/** Key product files hashed to prove snapshot identity differs across versions. */
export const FINGERPRINT_FILES = [
	"src/secretary/prompts.ts",
	"src/secretary/coordinator.ts",
	"src/secretary/tools.ts",
	"src/context/types.ts",
	"src/context/index.ts",
	"src/runtime/runtime.ts",
	"src/runtime/store.ts",
	"src/runtime/tool-runner.ts",
	"src/tools/file-ops.ts",
	"src/memory/store.ts",
	"src/memory/evidence.ts",
	"src/host/secretary-host.ts",
] as const;

export interface MaterializedSnapshot {
	label: VersionLabel | string;
	commit: string;
	dir: string;
	nodeModulesLink: string;
	fileHashes: Record<string, string>;
	compositeHash: string;
	createdAt: string;
}

export function sha256File(filePath: string): string {
	return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeSnapshotHashes(snapshotDir: string): {
	fileHashes: Record<string, string>;
	compositeHash: string;
} {
	const fileHashes: Record<string, string> = {};
	const parts: string[] = [];
	for (const rel of FINGERPRINT_FILES) {
		const full = path.join(snapshotDir, rel);
		if (!fs.existsSync(full)) {
			fileHashes[rel] = "MISSING";
			parts.push(`${rel}:MISSING`);
			continue;
		}
		const h = sha256File(full);
		fileHashes[rel] = h;
		parts.push(`${rel}:${h}`);
	}
	return {
		fileHashes,
		compositeHash: sha256Text(parts.join("\n")),
	};
}

/**
 * Resolve the exact 40-char Git commit hash without modifying checkout or refs.
 */
export function resolveCommitSha(repoRoot: string, ref: string): string {
	const out = execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", `${ref}^{commit}`], {
		encoding: "utf8",
	}).trim();
	if (!/^[0-9a-f]{40}$/.test(out)) {
		throw new Error(`Invalid commit SHA resolved for "${ref}": "${out}"`);
	}
	return out;
}

function resolveReadOnlyNodeModules(repoRoot: string): string {
	const direct = path.join(repoRoot, "node_modules");
	if (fs.existsSync(direct)) return direct;
	// Inside a linked git worktree, reuse the main repo's read-only node_modules
	// via git-common-dir without modifying either checkout.
	try {
		const commonDir = execFileSync("git", ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
			encoding: "utf8",
		}).trim();
		const mainRoot = path.dirname(commonDir);
		const candidate = path.join(mainRoot, "node_modules");
		if (fs.existsSync(candidate)) return candidate;
	} catch {
		// Fall through to explicit error
	}
	throw new Error(`Workspace node_modules not found at ${direct} (or git common dir parent).`);
}

/**
 * Materialize a frozen product snapshot into an isolated temp directory.
 * Caller is responsible for calling `cleanupSnapshot(snap)` when finished (or reusing inside a single run).
 */
export function materializeSnapshot(opts: {
	repoRoot: string;
	commit: string;
	label: string;
	cacheParentDir?: string;
}): MaterializedSnapshot {
	const resolvedSha = resolveCommitSha(opts.repoRoot, opts.commit);
	const parent = opts.cacheParentDir ?? path.join(os.tmpdir(), "mini-buddy-ext-snapshots");
	fs.mkdirSync(parent, { recursive: true });
	const dir = path.join(parent, `${opts.label}-${resolvedSha.slice(0, 12)}`);
	const markerPath = path.join(dir, ".snapshot-meta.json");

	const nodeModulesTarget = resolveReadOnlyNodeModules(opts.repoRoot);

	if (fs.existsSync(markerPath)) {
		try {
			const meta = JSON.parse(fs.readFileSync(markerPath, "utf8")) as MaterializedSnapshot;
			if (meta.commit === resolvedSha && fs.existsSync(path.join(dir, "src/host/secretary-host.ts"))) {
				const currentHashes = computeSnapshotHashes(dir);
				if (currentHashes.compositeHash === meta.compositeHash) {
					return meta;
				}
			}
		} catch {
			// Rebuild corrupted temp snapshot
		}
	}

	if (fs.existsSync(dir)) {
		removeSnapshotDir(dir);
	}
	fs.mkdirSync(dir, { recursive: true });

	const tarPath = path.join(parent, `${opts.label}-${resolvedSha.slice(0, 12)}-${process.pid}.tar`);
	try {
		execFileSync(
			"git",
			["-C", opts.repoRoot, "archive", "--format=tar", "-o", tarPath, resolvedSha, "src", "resources", "package.json", "tsconfig.json"],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		execFileSync("tar", ["-xf", tarPath, "-C", dir], { stdio: ["ignore", "pipe", "pipe"] });
	} finally {
		if (fs.existsSync(tarPath)) {
			fs.rmSync(tarPath, { force: true });
		}
	}

	const nodeModulesLink = path.join(dir, "node_modules");
	const linkType = process.platform === "win32" ? "junction" : "dir";
	fs.symlinkSync(nodeModulesTarget, nodeModulesLink, linkType);

	const { fileHashes, compositeHash } = computeSnapshotHashes(dir);
	const snap: MaterializedSnapshot = {
		label: opts.label,
		commit: resolvedSha,
		dir,
		nodeModulesLink,
		fileHashes,
		compositeHash,
		createdAt: new Date().toISOString(),
	};
	fs.writeFileSync(markerPath, JSON.stringify(snap, null, 2), "utf8");
	return snap;
}

/**
 * Safely remove a materialized snapshot directory WITHOUT following the node_modules junction/symlink.
 */
export function removeSnapshotDir(dir: string): void {
	if (!fs.existsSync(dir)) return;
	const nm = path.join(dir, "node_modules");
	try {
		const stat = fs.lstatSync(nm);
		if (stat.isSymbolicLink()) {
			fs.unlinkSync(nm);
		}
	} catch {
		// Not present
	}
	fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Verify that two materialized snapshots are strictly distinct from each other AND
 * that neither accidentally resolves inside the dev workspace root.
 */
export function assertDistinctSnapshots(
	a: MaterializedSnapshot,
	b: MaterializedSnapshot,
	repoRoot: string,
): { diffFiles: string[] } {
	if (a.commit === b.commit) {
		throw new Error(`Expected distinct commits, got identical ${a.commit}`);
	}
	const normRoot = path.resolve(repoRoot).toLowerCase() + path.sep;
	for (const s of [a, b]) {
		const normDir = path.resolve(s.dir).toLowerCase() + path.sep;
		if (normDir.startsWith(normRoot)) {
			throw new Error(`Snapshot dir ${s.dir} must live outside repoRoot ${repoRoot}`);
		}
	}
	const diffFiles = FINGERPRINT_FILES.filter((rel) => a.fileHashes[rel] !== b.fileHashes[rel]);
	if (diffFiles.length === 0) {
		throw new Error(`Snapshots ${a.label} and ${b.label} have identical fingerprinted product files!`);
	}
	return { diffFiles };
}
