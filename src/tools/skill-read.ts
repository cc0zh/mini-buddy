import fs from "node:fs/promises";
import path from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import type { AgentTool, AgentToolResult } from "../engine/index.ts";
import { isPathStrictlyInsideRoot, readRegularFileForHashOrPatch, resolveAllowedRoots } from "./path-security.ts";

export const DEFAULT_MAX_SKILL_BYTES = 64 * 1024;

export interface SkillSummary {
	name: string;
	description: string;
}

export interface SkillEntry extends SkillSummary {
	realPath: string;
	root: string;
}

export interface SkillReadDetails {
	ok: boolean;
	code?: "UNKNOWN_SKILL" | "SKILL_ERROR" | "ABORTED";
	name?: string;
	description?: string;
	bytes?: number;
	executable?: false;
	permissionsExpanded?: false;
}

function unquoteYamlScalar(raw: string): string {
	const t = raw.trim();
	if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
		return t.slice(1, -1).trim();
	}
	return t;
}

function parseFrontmatter(content: string): { name?: string; description?: string; body: string } | undefined {
	const normalized = content.replace(/^\uFEFF/, "");
	if (!normalized.startsWith("---")) return undefined;
	const endMatch = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!endMatch) return undefined;
	const [, rawYaml, body] = endMatch;
	let name: string | undefined;
	let description: string | undefined;
	for (const line of rawYaml.split(/\r?\n/)) {
		const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
		if (!m) continue;
		const key = m[1].toLowerCase();
		const val = unquoteYamlScalar(m[2]);
		if (key === "name" && val) name = val;
		if (key === "description" && val) description = val;
	}
	return { name, description, body: body.trim() };
}

/**
 * Scan ONLY explicit host-trusted skill directories for immediate `<root>/<dir>/SKILL.md` entries.
 * Never executes scripts, never follows symlink escapes, and never accepts untrusted/write dirs.
 */
export async function loadTrustedSkillCatalog(
	trustedDirs: readonly string[],
	maxSkillBytes = DEFAULT_MAX_SKILL_BYTES,
): Promise<SkillEntry[]> {
	const roots = resolveAllowedRoots(trustedDirs);
	const catalog: SkillEntry[] = [];
	const seenNames = new Set<string>();

	for (const root of roots) {
		const dirents = await fs.readdir(root, { withFileTypes: true });
		dirents.sort((a, b) => a.name.localeCompare(b.name));
		for (const d of dirents) {
			if (!d.isDirectory()) continue;
			const candidate = path.join(root, d.name, "SKILL.md");
			let realPath: string;
			try {
				realPath = await fs.realpath(candidate);
			} catch {
				continue;
			}
			if (!isPathStrictlyInsideRoot(realPath, root)) continue;
			const loaded = await readRegularFileForHashOrPatch(realPath, maxSkillBytes);
			if (!loaded.ok) continue;
			const text = loaded.raw.toString("utf8");
			if (text.includes("\0")) continue;
			const parsed = parseFrontmatter(text);
			if (!parsed?.name || !parsed.description) continue;
			const name = parsed.name.trim();
			if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) continue;
			if (seenNames.has(name)) continue;
			seenNames.add(name);
			catalog.push({ name, description: parsed.description.trim(), realPath, root });
		}
	}
	return catalog;
}

export function createSkillReadTool(
	catalog: readonly SkillEntry[],
	maxSkillBytes = DEFAULT_MAX_SKILL_BYTES,
): AgentTool<any, SkillReadDetails> {
	const byName = new Map(catalog.map((s) => [s.name, s]));
	const parameters = obj({
		name: str({
			minLength: 1,
			maxLength: 64,
			description: "Exact name of a trusted skill listed in the skill catalog.",
		}),
	});
	const catalogSummary =
		catalog.length > 0
			? `Available skills: ${catalog.map((s) => `${s.name} (${s.description})`).join("; ")}.`
			: "No trusted skills are registered.";

	return {
		name: "skill_read",
		label: "Skill Read",
		description: `Read the body of a trusted SKILL.md instruction by exact name (read-only; never executes scripts or expands permissions). ${catalogSummary}`,
		parameters,
		replay: "safe",
		async execute(_toolCallId, params, signal): Promise<AgentToolResult<SkillReadDetails>> {
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "Error (ABORTED): Operation aborted." }],
					details: { ok: false, code: "ABORTED" },
					isError: true,
				};
			}
			const entry = byName.get(params.name.trim());
			if (!entry) {
				return {
					content: [
						{
							type: "text",
							text: `Error (UNKNOWN_SKILL): Skill "${params.name}" is not in the host-trusted skill catalog. Untrusted directories and arbitrary paths cannot be loaded.`,
						},
					],
					details: { ok: false, code: "UNKNOWN_SKILL" },
					isError: true,
				};
			}
			const loaded = await readRegularFileForHashOrPatch(entry.realPath, maxSkillBytes);
			if (!loaded.ok) {
				return {
					content: [{ type: "text", text: `Error (SKILL_ERROR): ${loaded.message}` }],
					details: { ok: false, code: "SKILL_ERROR" },
					isError: true,
				};
			}
			const parsed = parseFrontmatter(loaded.raw.toString("utf8"));
			const body = parsed?.body ?? loaded.raw.toString("utf8");
			const header = `[skill_read] name=${entry.name} trust=trusted_instruction_only executable=false permissionsExpanded=false`;
			return {
				content: [{ type: "text", text: `${header}\n${body}` }],
				details: {
					ok: true,
					name: entry.name,
					description: entry.description,
					bytes: loaded.raw.length,
					executable: false,
					permissionsExpanded: false,
				},
			};
		},
	};
}
