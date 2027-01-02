import { bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { AgentToolResult } from "../engine/index.ts";
import { getToolExecutionContext, type RuntimeToolSpec } from "../runtime/index.ts";
import { hasSubstantiveEvidenceOverlap, hasSubstantiveTargetContent, resolveMemoryEvidence } from "./evidence.ts";
import { detectPromptInjection } from "./safety.ts";
import { clipCodePoints, getEffectiveMemoryText } from "./text.ts";
import type { MemoryCategory, MemoryToolOptions, MemoryUserEvidence } from "./types.ts";

const MEMORY_CATEGORY_SCHEMA = union([
	lit("profile"),
	lit("preferences"),
	lit("decisions"),
	lit("experiences"),
	lit("context"),
]);

function inferDefaultCategory(kind: "preference" | "fact" | undefined, key: string): MemoryCategory {
	return kind === "preference" || key.startsWith("pref/") ? "preferences" : "context";
}

function jsonResult<T>(data: T, isError = false): AgentToolResult<T> {
	return {
		content: [{ type: "text", text: JSON.stringify(data) }],
		details: data,
		...(isError ? { isError: true } : {}),
	};
}

function checkWriteEvidence(
	options: MemoryToolOptions,
	action: "write" | "delete",
	userQuote: string,
): { ok: true; evidence: MemoryUserEvidence; groundedText: string } | { ok: false; result: AgentToolResult<any> } {
	const execCtx = getToolExecutionContext();
	if (!execCtx) {
		return {
			ok: false,
			result: jsonResult(
				{ ok: false, code: "MEMORY_ROLE_FORBIDDEN", error: "Missing tool execution context." },
				true,
			),
		};
	}
	const authority = options.getWriteAuthority(execCtx);
	if (!authority.allowed) {
		return {
			ok: false,
			result: jsonResult(
				{
					ok: false,
					code: authority.code,
					error: authority.reason,
				},
				true,
			),
		};
	}
	const resolved = resolveMemoryEvidence(action, userQuote, authority.evidence);
	if (!resolved.ok) {
		return {
			ok: false,
			result: jsonResult({ ok: false, code: resolved.code, error: resolved.error }, true),
		};
	}
	return { ok: true, evidence: resolved.evidence, groundedText: resolved.groundedText };
}

export function createMemoryTools(options: MemoryToolOptions): RuntimeToolSpec[] {
	const maxLimit = options.maxSearchLimit ?? 20;

	const searchSpec: RuntimeToolSpec = {
		replay: "safe",
		tool: {
			name: "memory_search",
			label: "Search Personal Memory",
			description: "检索有效跨会话个人记忆（偏好或长事实）；不含已删记录。",
			parameters: obj({
				query: str({ minLength: 1, maxLength: 200 }),
				kind: opt(union([lit("preference"), lit("fact")])),
				category: opt(MEMORY_CATEGORY_SCHEMA),
				limit: opt(int({ minimum: 1, maximum: maxLimit })),
			}),
			execute: async (_toolCallId, params) => {
				const limit = params.limit ?? 10;
				const sqlHits = options.store.search(params.query, {
					kind: params.kind,
					limit,
				});
				if (!options.store.hasStructuredVault()) {
					const filteredSql = params.category
						? sqlHits.filter((hit) => inferDefaultCategory(hit.kind, hit.key) === params.category)
						: sqlHits;
					return jsonResult({ ok: true, count: filteredSql.length, hits: filteredSql });
				}
				const vaultHits = options.store.searchBm25f(params.query, {
					category: params.category,
					limit: Math.max(limit * 2, 16),
					skipFillers: false,
				});
				const vaultByKey = new Map<string, (typeof vaultHits)[number]>();
				for (const vh of vaultHits) {
					if (vh.key) vaultByKey.set(vh.key, vh);
				}
				const seenKeys = new Set<string>();
				const merged: Array<Record<string, unknown>> = [];
				for (const hit of sqlHits) {
					const matchedVault = vaultByKey.get(hit.key) ?? options.store.readStructuredMemory(hit.key);
					const resolvedCategory = matchedVault?.category ?? inferDefaultCategory(hit.kind, hit.key);
					if (params.category && resolvedCategory !== params.category) {
						continue;
					}
					seenKeys.add(hit.key);
					merged.push(
						matchedVault
							? {
									...hit,
									relativePath: matchedVault.relativePath,
									category: matchedVault.category,
								}
							: { ...hit, category: resolvedCategory },
					);
				}
				for (const vh of vaultHits) {
					if (merged.length >= limit) break;
					const dedupeKey = vh.key ?? vh.relativePath;
					if (seenKeys.has(dedupeKey)) continue;
					const mappedKind = vh.category === "preferences" ? "preference" : "fact";
					if (params.kind && mappedKind !== params.kind) continue;
					seenKeys.add(dedupeKey);
					merged.push({
						key: dedupeKey,
						relativePath: vh.relativePath,
						category: vh.category,
						kind: mappedKind,
						title: vh.title,
						content: vh.abstract,
						score: vh.score,
						version: vh.version ?? 1,
						source: "vault",
					});
				}
				return jsonResult({ ok: true, count: merged.length, hits: merged });
			},
		},
	};

	const readSpec: RuntimeToolSpec = {
		replay: "safe",
		tool: {
			name: "memory_read",
			label: "Read Personal Memory Detail",
			description: "按 relativePath（如 preferences/quote-display.md）或 key 按需读取单条个人记忆完整正文与元数据。",
			parameters: obj({
				path: opt(
					str({ minLength: 1, maxLength: 160, description: "记忆相对路径，如 preferences/quote-display.md" }),
				),
				key: opt(str({ minLength: 1, maxLength: 80, description: "记忆稳定键，如 pref/quote_display" })),
			}),
			execute: async (_toolCallId, params) => {
				const target = params.path?.trim() || params.key?.trim();
				if (!target) {
					return jsonResult({ ok: false, code: "INVALID_INPUT", error: "请提供 path 或 key。" }, true);
				}
				const structured = options.store.readStructuredMemory(target);
				if (structured) {
					return jsonResult({
						ok: true,
						relativePath: structured.relativePath,
						category: structured.category,
						...(structured.frontmatter.key ? { key: structured.frontmatter.key } : {}),
						frontmatter: structured.frontmatter,
						body: structured.body,
					});
				}
				const sqlRec = options.store.getByKey(target);
				if (sqlRec) {
					return jsonResult({
						ok: true,
						key: sqlRec.key,
						kind: sqlRec.kind,
						version: sqlRec.version,
						pinned: sqlRec.pinned,
						title: sqlRec.title,
						body: getEffectiveMemoryText(sqlRec),
						updatedAt: sqlRec.updatedAt,
					});
				}
				return jsonResult({ ok: false, code: "NOT_FOUND", error: `未找到记忆条目：${target}` }, true);
			},
		},
	};

	const writeSpec: RuntimeToolSpec = {
		replay: "never",
		tool: {
			name: "memory_write",
			label: "Save Or Update Personal Memory",
			// Old calls may still carry model prose. Strip only those fields before Pi's strict validation.
			prepareArguments: (args) => {
				if (!args || typeof args !== "object" || Array.isArray(args)) return args;
				const { title: _title, content: _content, keywords: _keywords, ...rest } = args as Record<string, unknown>;
				return rest;
			},
			description:
				"新增/更新/恢复长期记忆（禁存当次例外或凭据）。仅依本轮真实用户原话 userQuote 落盘；同主题复用 key 并传 expectedVersion，多项分条调用。",
			parameters: options.store.hasStructuredVault()
				? obj({
						key: str({ minLength: 1, maxLength: 80, description: "稳定主题键，如 pref/quote_display" }),
						kind: opt(union([lit("preference"), lit("fact")], { description: "preference 常驻 / fact 按需" })),
						category: opt(MEMORY_CATEGORY_SCHEMA),
						pinned: opt(bool()),
						expectedVersion: opt(int({ minimum: 0, description: "新建 0；更新传当前版本" })),
						userQuote: str({
							minLength: 2,
							maxLength: 240,
							description: "本轮真实用户完整原话（含主题/否定/条件）",
						}),
					})
				: obj({
						key: str({ minLength: 1, maxLength: 80, description: "稳定主题键，如 pref/quote_display" }),
						kind: opt(union([lit("preference"), lit("fact")], { description: "preference 常驻 / fact 按需" })),
						pinned: opt(bool()),
						expectedVersion: opt(int({ minimum: 0, description: "新建 0；更新传当前版本" })),
						userQuote: str({
							minLength: 2,
							maxLength: 240,
							description: "本轮真实用户完整原话（含主题/否定/条件）",
						}),
					}),
			execute: async (_toolCallId, params) => {
				const check = checkWriteEvidence(options, "write", params.userQuote);
				if (!check.ok) return check.result;
				const injectionScan = detectPromptInjection(check.groundedText);
				if (!injectionScan.safe) {
					return jsonResult(
						{
							ok: false,
							code: "PROMPT_INJECTION_REJECTED",
							error: `Refused to store memory matching prompt-injection guard (${injectionScan.matchedRule}).`,
						},
						true,
					);
				}
				if (!hasSubstantiveTargetContent(check.groundedText)) {
					return jsonResult(
						{
							ok: false,
							code: "USER_EVIDENCE_TARGET_MISMATCH",
							error:
								"userQuote contains only directive/temporal words without substantive topic content. " +
								"Cite the exact phrase expressing the preference or fact, or clarify via ask_user.",
						},
						true,
					);
				}
				const prev = options.store.getByKey(params.key);
				const prevEffective = prev ? getEffectiveMemoryText(prev) : undefined;
				if (prevEffective !== undefined && !hasSubstantiveEvidenceOverlap(prevEffective, [check.groundedText])) {
					return jsonResult(
						{
							ok: false,
							code: "USER_EVIDENCE_TARGET_MISMATCH",
							error:
								"Current genuine user quote does not substantively relate to the existing memory key being updated. " +
								"Choose a matching key for this new topic or confirm with ask_user before overwriting an unrelated preference.",
						},
						true,
					);
				}
				const title = clipCodePoints(check.groundedText, 48, {
					normalizeWhitespace: true,
					countEllipsis: true,
				}).text;
				const res = options.store.upsert(
					{
						key: params.key,
						kind: params.kind,
						title,
						content: check.groundedText,
						keywords: "",
						pinned: params.pinned,
						expectedVersion: params.expectedVersion,
					},
					check.evidence,
				);
				if (!res.ok) return jsonResult(res, true);
				let vaultCategory: MemoryCategory | undefined;
				let vaultRelativePath: string | undefined;
				if (options.store.hasStructuredVault()) {
					try {
						const category: MemoryCategory = params.category ?? inferDefaultCategory(params.kind, params.key);
						vaultCategory = category;
						const vaultRes = options.store.upsertStructured({
							category,
							key: res.record.key,
							title,
							body: check.groundedText,
							source: "memory_write",
							pinned: res.record.pinned,
							version: res.record.version,
						});
						if (vaultRes.ok) {
							vaultRelativePath = vaultRes.entry.relativePath;
						}
					} catch {
						// Best-effort vault mirror; SQLite remains authoritative for memory_write.
					}
				}
				return jsonResult({
					...res,
					...(vaultCategory ? { category: vaultCategory } : {}),
					...(vaultRelativePath ? { relativePath: vaultRelativePath } : {}),
					storedFromUserInput: true,
					...(prevEffective !== undefined && res.action === "updated" ? { previousContent: prevEffective } : {}),
				});
			},
		},
	};

	const deleteSpec: RuntimeToolSpec = {
		replay: "never",
		tool: {
			name: "memory_delete",
			label: "Delete Personal Memory",
			description:
				"按 key 或 vault relativePath 删除记忆（须本轮真实用户明确要求忘记并传 userQuote）；不改聊天历史。",
			parameters: obj({
				key: opt(str({ minLength: 1, maxLength: 80 })),
				path: opt(str({ minLength: 1, maxLength: 160, description: "记忆相对路径，如 decisions/use-sqlite.md" })),
				expectedVersion: opt(int({ minimum: 0 })),
				userQuote: str({ minLength: 2, maxLength: 240, description: "本轮真实用户要求删除的原话" }),
			}),
			execute: async (_toolCallId, params) => {
				const keyParam = params.key?.trim();
				const pathParam = params.path?.trim();
				const target = keyParam || pathParam;
				if (!target) {
					return jsonResult({ ok: false, code: "INVALID_INPUT", error: "请提供 key 或 path。" }, true);
				}
				const check = checkWriteEvidence(options, "delete", params.userQuote);
				if (!check.ok) return check.result;
				const existing = keyParam ? options.store.getByKey(keyParam) : undefined;
				if (existing) {
					const targetText = getEffectiveMemoryText(existing);
					if (!hasSubstantiveEvidenceOverlap(targetText, [check.groundedText])) {
						return jsonResult(
							{
								ok: false,
								code: "USER_EVIDENCE_TARGET_MISMATCH",
								error:
									"Current genuine user quote does not substantively identify this memory to delete. " +
									"Do NOT delete an unrelated memory using fabricated metadata or a generic quote from the current turn. Confirm via ask_user first.",
							},
							true,
						);
					}
					const res = options.store.delete(
						{ key: keyParam!, expectedVersion: params.expectedVersion },
						check.evidence,
					);
					return jsonResult(res, !res.ok);
				}
				if (options.store.hasStructuredVault()) {
					const vaultEntry = options.store.readStructuredMemory(pathParam ?? keyParam!);
					if (vaultEntry) {
						const vaultTargetText = `${vaultEntry.frontmatter.title}\n${vaultEntry.body}`;
						if (!hasSubstantiveEvidenceOverlap(vaultTargetText, [check.groundedText])) {
							return jsonResult(
								{
									ok: false,
									code: "USER_EVIDENCE_TARGET_MISMATCH",
									error:
										"Current genuine user quote does not substantively identify this memory to delete. " +
										"Do NOT delete an unrelated memory using fabricated metadata or a generic quote from the current turn. Confirm via ask_user first.",
								},
								true,
							);
						}
						const linkedKey = vaultEntry.frontmatter.key?.trim();
						if (linkedKey) {
							const sqlRow = options.store.getByKey(linkedKey);
							if (sqlRow) {
								const sqlRes = options.store.delete(
									{ key: linkedKey, expectedVersion: params.expectedVersion },
									check.evidence,
								);
								if (!sqlRes.ok) {
									return jsonResult(sqlRes, true);
								}
							}
						}
						const deleted = options.store.deleteStructured(vaultEntry.relativePath);
						if (deleted || linkedKey) {
							return jsonResult({
								ok: true,
								status: "deleted",
								deleted: true,
								source: "vault",
								relativePath: vaultEntry.relativePath,
								...(linkedKey ? { key: linkedKey } : {}),
							});
						}
					}
				}
				if (keyParam) {
					const res = options.store.delete(
						{ key: keyParam, expectedVersion: params.expectedVersion },
						check.evidence,
					);
					return jsonResult(res, !res.ok);
				}
				return jsonResult({ ok: true, status: "not_found", path: pathParam });
			},
		},
	};

	return [searchSpec, readSpec, writeSpec, deleteSpec];
}
